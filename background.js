importScripts("shared.js");

const MENU_ID = "reverse-image-prompt";
const SETTINGS_MENU_ID = "reverse-image-prompt-settings";
const SETUP_FLOW_STORAGE_KEY = "ript_setup_flow";
const SETUP_FLOW_MAX_AGE_MS = 30 * 60 * 1000;
const tabAnalysisSessions = new Map();

void restrictStorageAccess();
chrome.runtime.onInstalled.addListener(() => {
  setupContextMenu();
  void restrictStorageAccess();
});
chrome.runtime.onStartup.addListener(() => {
  setupContextMenu();
  void restrictStorageAccess();
});
chrome.tabs.onRemoved.addListener((tabId) => {
  invalidateTabAnalysis(tabId);
  void clearSetupFlowForClosedTab(tabId);
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // Only react to real navigations. Spurious "loading" events would cancel in-flight work.
  if (!changeInfo.url) return;
  invalidateTabAnalysis(tabId);
  void sendToTab(tabId, { type: "RIPT_RESET_UI" }).catch(() => null);
});
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id || !isSupportedPage(tab.url)) return;

  const settings = await getBindingSettings();
  if (!hasCompleteBinding(settings)) {
    await beginSetupFlow({
      kind: "picker",
      sourceTabId: tab.id,
      sourceWindowId: tab.windowId
    });
    return;
  }

  const hasApiAccess = await requestApiOriginAccess(settings[STORAGE_KEYS.apiUrl]);
  if (!hasApiAccess) {
    await beginSetupFlow({
      kind: "picker",
      sourceTabId: tab.id,
      sourceWindowId: tab.windowId
    });
    return;
  }

  await ensureContentScript(tab.id);
  await sendToTab(tab.id, { type: "RIPT_TOGGLE_PICKER" });
});

async function restrictStorageAccess() {
  const trustedContextsOnly = { accessLevel: "TRUSTED_CONTEXTS" };
  const storageAreas = [chrome.storage.local, chrome.storage.sync, chrome.storage.session]
    .filter((area) => typeof area?.setAccessLevel === "function");
  await Promise.allSettled(
    storageAreas.map((area) => area.setAccessLevel(trustedContextsOnly))
  );
}

function hasCompleteBinding(settings) {
  return Boolean(
    settings?.[STORAGE_KEYS.apiKey]
    && settings?.[STORAGE_KEYS.apiUrl]
    && settings?.[STORAGE_KEYS.model]
  );
}

async function getSetupFlow() {
  const stored = await chrome.storage.session.get(SETUP_FLOW_STORAGE_KEY);
  const flow = stored[SETUP_FLOW_STORAGE_KEY];
  if (!flow || typeof flow !== "object") return null;
  if (!flow.createdAt || Date.now() - flow.createdAt > SETUP_FLOW_MAX_AGE_MS) {
    await chrome.storage.session.remove(SETUP_FLOW_STORAGE_KEY);
    return null;
  }
  return flow;
}

async function clearSetupFlowForClosedTab(tabId) {
  const flow = await getSetupFlow();
  if (flow?.settingsTabId === tabId) {
    await chrome.storage.session.remove(SETUP_FLOW_STORAGE_KEY);
  }
}

async function beginSetupFlow({
  kind,
  sourceTabId,
  sourceWindowId,
  pendingImage = null
}) {
  const existing = await getSetupFlow();
  const existingSettingsTab = Number.isInteger(existing?.settingsTabId)
    ? await chrome.tabs.get(existing.settingsTabId).catch(() => null)
    : null;
  const flow = {
    kind,
    sourceTabId,
    sourceWindowId,
    pendingImage,
    settingsTabId: existingSettingsTab?.id || null,
    createdAt: Date.now()
  };

  if (existingSettingsTab?.id) {
    await chrome.storage.session.set({ [SETUP_FLOW_STORAGE_KEY]: flow });
    await chrome.tabs.update(existingSettingsTab.id, { active: true });
    await chrome.windows.update(existingSettingsTab.windowId, { focused: true }).catch(() => null);
    return;
  }

  const createProperties = {
    url: chrome.runtime.getURL("popup.html?setup=1"),
    active: false
  };
  if (Number.isInteger(sourceWindowId)) {
    createProperties.windowId = sourceWindowId;
  }
  // Store the continuation before the settings page starts. Otherwise a fast
  // page load can ask for its setup state before the newly-created flow exists.
  await chrome.storage.session.set({ [SETUP_FLOW_STORAGE_KEY]: flow });
  const settingsTab = await chrome.tabs.create(createProperties);
  flow.settingsTabId = settingsTab.id || null;
  await chrome.storage.session.set({ [SETUP_FLOW_STORAGE_KEY]: flow });
  if (settingsTab.id) {
    await chrome.tabs.update(settingsTab.id, { active: true });
  }
}

async function continueSetupFlow({ apiKey, apiUrl, model, settingsTabId }) {
  const flow = await getSetupFlow();
  if (!flow) {
    return {
      resumed: false,
      closeSettings: false,
      message: t("connectionSaved")
    };
  }

  await chrome.storage.session.remove(SETUP_FLOW_STORAGE_KEY);
  const sourceTab = await chrome.tabs.get(flow.sourceTabId).catch(() => null);
  if (!sourceTab || !isSupportedPage(sourceTab.url)) {
    return {
      resumed: false,
      closeSettings: false,
      message: t("connectionSavedSourceClosed")
    };
  }

  await chrome.tabs.update(sourceTab.id, { active: true });
  await chrome.windows.update(sourceTab.windowId, { focused: true }).catch(() => null);
  await ensureContentScript(sourceTab.id);

  if (flow.kind === "analyze" && flow.pendingImage?.srcUrl) {
    void analyzeImage({
      tabId: sourceTab.id,
      srcUrl: flow.pendingImage.srcUrl,
      point: flow.pendingImage.point || { x: 120, y: 120 },
      imageContext: flow.pendingImage.imageContext || null,
      apiKey,
      apiUrl,
      model
    });
  } else {
    await sendToTab(sourceTab.id, { type: "RIPT_TOGGLE_PICKER" });
  }

  return {
    resumed: true,
    closeSettings: Number.isInteger(settingsTabId)
      && settingsTabId === flow.settingsTabId,
    message: flow.kind === "analyze"
      ? t("connectionResumedAnalysis")
      : t("connectionResumedPicker")
  };
}

function setupContextMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_ID,
      title: t("contextMenuAnalyze"),
      contexts: ["image"]
    });
    chrome.contextMenus.create({
      id: SETTINGS_MENU_ID,
      title: t("contextMenuSettings"),
      contexts: ["action"]
    });
  });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === SETTINGS_MENU_ID) {
    await chrome.runtime.openOptionsPage();
    return;
  }

  if (info.menuItemId !== MENU_ID || !tab?.id || !info.srcUrl) return;

  await ensureContentScript(tab.id);
  const imageContext = await getLastImageContext(tab.id);

  const settings = await getBindingSettings();
  const pendingImage = {
    srcUrl: info.srcUrl,
    point: imageContext.point,
    imageContext: {
      ...imageContext,
      windowId: tab.windowId
    }
  };
  if (!hasCompleteBinding(settings)
      || !await requestApiOriginAccess(settings[STORAGE_KEYS.apiUrl])) {
    await beginSetupFlow({
      kind: "analyze",
      sourceTabId: tab.id,
      sourceWindowId: tab.windowId,
      pendingImage
    });
    return;
  }

  await startReverseImageFlow({
    tabId: tab.id,
    ...pendingImage
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "RIPT_ANALYZE_SELECTED_IMAGE") {
    const tabId = sender.tab?.id;
    const srcUrl = String(message.srcUrl || "");
    if (!tabId || !srcUrl) {
      sendResponse({ ok: false, message: t("noAnalyzableImage") });
      return false;
    }

    sendResponse({ ok: true });
    void startReverseImageFlow({
      tabId,
      srcUrl,
      point: message.point || { x: 120, y: 120 },
      requestId: String(message.requestId || ""),
      imageContext: {
        imageRect: message.imageRect || null,
        viewport: message.viewport || null,
        windowId: sender.tab?.windowId
      },
      // Content script already alive (it sent this). Re-inject would dispose its UI.
      skipEnsure: true
    });
    return false;
  }

  if (message?.type === "RIPT_GET_SETUP_STATE") {
    getSetupFlow()
      .then((flow) => sendResponse({
        ok: true,
        active: Boolean(flow),
        kind: flow?.kind || null
      }))
      .catch(() => sendResponse({ ok: false, active: false, kind: null }));
    return true;
  }

  if (message?.type === "RIPT_CONTINUE_SETUP_FLOW") {
    handleSetupContinuation(sender)
      .then((response) => sendResponse(response))
      .catch((error) => sendResponse({
        ok: false,
        resumed: false,
        closeSettings: false,
        message: normalizeError(error)
      }));
    return true;
  }

  if (message?.type === "RIPT_OPEN_SETTINGS") {
    void chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === "RIPT_OPEN_PROMPT_DESTINATION") {
    handlePromptDestination(message)
      .then((response) => sendResponse(response))
      .catch((error) => sendResponse({
        ok: false,
        opened: false,
        filled: false,
        message: normalizeError(error)
      }));
    return true;
  }

  if (message?.type === "RIPT_REWRITE_JSON_PROMPT") {
    handleJsonRewrite(message)
      .then((response) => sendResponse(response))
      .catch((error) => sendResponse({
        ok: false,
        message: normalizeError(error)
      }));
    return true;
  }

  if (message?.type === "RIPT_LIST_MODELS") {
    handleListModels(message)
      .then((response) => sendResponse(response))
      .catch((error) => sendResponse({
        ok: false,
        models: [],
        message: normalizeError(error)
      }));
    return true;
  }

  if (message?.type === "RIPT_SAVE_PROFILES") {
    handleSaveProfiles(message)
      .then((response) => sendResponse(response))
      .catch((error) => sendResponse({
        ok: false,
        message: normalizeError(error)
      }));
    return true;
  }

  if (message?.type === "RIPT_GET_APP_STATE") {
    getAppState()
      .then((state) => sendResponse({ ok: true, ...state }))
      .catch((error) => sendResponse({
        ok: false,
        message: normalizeError(error)
      }));
    return true;
  }

  if (message?.type !== "RIPT_TEST_SAVE_BINDING") return false;

  handleBindingMessage(message)
    .then((response) => sendResponse(response))
    .catch((error) => sendResponse({
      ok: false,
      message: normalizeError(error)
    }));

  return true;
});

async function handleJsonRewrite(message) {
  const settings = await getBindingSettings();

  const apiKey = settings[STORAGE_KEYS.apiKey];
  const apiUrl = settings[STORAGE_KEYS.apiUrl];
  const model = settings[STORAGE_KEYS.model] || DEFAULT_MODEL;
  const currentJson = String(message.currentJson || "").trim();
  const rewriteTarget = String(message.rewriteTarget || "").trim();

  if (!apiKey || !apiUrl || !model) {
    throw new Error(t("bindConnectionFirst"));
  }

  if (!currentJson || !rewriteTarget) {
    throw new Error(t("jsonAndRewriteRequired"));
  }

  const rewritten = await rewriteJsonPrompt({
    apiKey,
    apiUrl,
    model,
    currentJson,
    rewriteTarget
  });

  return {
    ok: true,
    json: rewritten
  };
}

async function handlePromptDestination(message) {
  const prompt = String(message.prompt || "").trim();
  const destination = String(message.destination || "");

  if (destination === "copy") {
    return {
      ok: true,
      opened: false,
      filled: false,
      copied: true,
      message: t("copiedPromptToast")
    };
  }

  const destinations = {
    chatgpt: {
      label: "ChatGPT",
      url: "https://chatgpt.com/",
      origin: "https://chatgpt.com/*"
    },
    gemini: {
      label: "Gemini",
      url: "https://gemini.google.com/app",
      origin: "https://gemini.google.com/*"
    },
    claude: {
      label: "Claude",
      url: "https://claude.ai/new",
      origin: "https://claude.ai/*"
    },
    midjourney: {
      label: "Midjourney",
      url: "https://www.midjourney.com/imagine",
      origin: "https://www.midjourney.com/*"
    }
  };
  const target = destinations[destination];

  if (!prompt) {
    throw new Error(t("emptyPromptCannotOpen"));
  }
  if (!target) {
    throw new Error(t("unsupportedDestination"));
  }

  // Opening a new tab does not carry the current page's activeTab grant to the
  // destination. Ask only for the site the user explicitly selected, while the
  // click still counts as a user gesture, so the prompt can be filled there.
  const hasSiteAccess = await chrome.permissions.request({ origins: [target.origin] })
    .catch(() => false);

  if (!hasSiteAccess) {
    return {
      ok: true,
      opened: false,
      filled: false,
      permissionDenied: true,
      message: t("destinationPermissionDenied", [target.label])
    };
  }

  const tab = await chrome.tabs.create({ url: target.url, active: true });
  if (!tab?.id) {
    return {
      ok: true,
      opened: false,
      filled: false,
      message: t("destinationOpenFailedCopied", [target.label])
    };
  }

  await waitForTabReady(tab.id, 20000).catch(() => null);
  const injection = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: fillPromptComposer,
    args: [prompt, destination]
  }).catch(() => []);
  const filled = injection.some((item) => item?.result === true);

  return {
    ok: true,
    opened: true,
    filled,
    message: filled
      ? t("destinationFilled", [target.label])
      : t("destinationOpenedPaste", [target.label])
  };
}

function waitForTabReady(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      reject(new Error(t("destinationLoadTimeout")));
    }, timeoutMs);

    function onUpdated(updatedTabId, changeInfo) {
      if (updatedTabId !== tabId || changeInfo.status !== "complete") return;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    void chrome.tabs.get(tabId).then((tab) => {
      if (tab.status !== "complete") return;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    }).catch(() => null);
  });
}

async function fillPromptComposer(prompt, destination) {
  const adapters = {
    chatgpt: {
      composerSelectors: [
        "#prompt-textarea[contenteditable='true']",
        "textarea[name='prompt-textarea']",
        "textarea[placeholder]"
      ],
      sendSelectors: [
        "[data-testid='send-button']",
        "#composer-submit-button",
        "button[aria-label='Send prompt']",
        "button[aria-label='发送提示']"
      ],
      stopSelectors: [
        "[data-testid='stop-button']",
        "button[aria-label='Stop streaming']",
        "button[aria-label='Stop generating']",
        "button[aria-label='停止生成']"
      ],
      userMessageSelectors: ["[data-message-author-role='user']"],
      isConversationPath: (path) => /^\/c\/[^/]+/.test(path)
    },
    gemini: {
      composerSelectors: [
        "rich-textarea .ql-editor[contenteditable='true'][role='textbox']",
        ".ql-editor[contenteditable='true'][aria-label*='Gemini']",
        "rich-textarea [contenteditable='true'][role='textbox']"
      ],
      sendSelectors: [
        "button.send-button",
        "button[aria-label='Send message']",
        "button[aria-label='Send']",
        "button[aria-label='发送消息']",
        "button[aria-label='发送']"
      ],
      stopSelectors: [
        "button[aria-label='Stop response']",
        "button[aria-label='Stop generating']",
        "button[aria-label='停止回答']",
        "button[aria-label='停止生成']",
        ".stop-button"
      ],
      userMessageSelectors: [
        "user-query",
        ".user-query-container",
        "[data-test-id*='user-query']",
        "[class*='user-query']"
      ],
      isConversationPath: (path) => /^\/app\/[^/]+/.test(path)
    },
    claude: {
      composerSelectors: [
        "div[contenteditable='true'].ProseMirror",
        "div[contenteditable='true'][aria-label*='Write']",
        "fieldset textarea",
        "textarea"
      ],
      sendSelectors: [
        "button[aria-label='Send Message']",
        "button[aria-label='Send message']",
        "button[aria-label='发送消息']"
      ],
      stopSelectors: [
        "button[aria-label='Stop Response']",
        "button[aria-label='Stop generating']",
        "button[aria-label='停止生成']"
      ],
      userMessageSelectors: ["[data-testid='user-message']", "[data-test-render-count]"],
      isConversationPath: (path) => /\/chat\//.test(path)
    },
    midjourney: {
      composerSelectors: [
        "textarea",
        "div[contenteditable='true']",
        "input[type='text']"
      ],
      sendSelectors: [
        "button[type='submit']",
        "button[aria-label*='Submit']",
        "button[aria-label*='Generate']"
      ],
      stopSelectors: [],
      userMessageSelectors: [],
      isConversationPath: () => false
    }
  };
  const adapter = adapters[destination];
  if (!adapter) return false;

  const normalize = (value) => String(value || "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const isVisible = (element) => Boolean(
    element
    && element.isConnected
    && element.getBoundingClientRect().width > 80
    && element.getBoundingClientRect().height > 20
  );
  const findComposer = () => adapter.composerSelectors
    .map((selector) => document.querySelector(selector))
    .find(isVisible);
  const readComposer = (composer) => {
    if (!composer) return "";
    if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
      return composer.value;
    }
    return composer.innerText || composer.textContent || "";
  };
  const dispatchInput = (composer, inputType, data = null) => {
    try {
      composer.dispatchEvent(new InputEvent("input", {
        bubbles: true,
        composed: true,
        inputType,
        data
      }));
    } catch {
      composer.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    }
    composer.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const selectComposerContents = (composer) => {
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(composer);
    selection?.removeAllRanges();
    selection?.addRange(range);
    return selection;
  };
  const writeComposer = (composer, value) => {
    composer.focus();
    if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
      const prototype = composer instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
      setter?.call(composer, value);
      dispatchInput(composer, "insertText", value);
      return;
    }

    const selection = selectComposerContents(composer);
    const inserted = document.execCommand("insertText", false, value);
    selection?.removeAllRanges();

    // execCommand creates the native paragraph structure expected by Quill and
    // ProseMirror. The fallback is only used if a site blocks that command.
    if (!inserted || normalize(readComposer(composer)) !== normalize(value)) {
      composer.textContent = value;
      dispatchInput(composer, "insertText", value);
    }
  };
  const clearComposer = (composer, expectedText) => {
    if (!composer || normalize(readComposer(composer)) !== normalize(expectedText)) return false;
    composer.focus();

    if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
      const prototype = composer instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
      setter?.call(composer, "");
      dispatchInput(composer, "deleteContentBackward");
      return true;
    }

    const selection = selectComposerContents(composer);
    document.execCommand("delete", false);
    selection?.removeAllRanges();
    dispatchInput(composer, "deleteContentBackward");

    // When the site's model is already empty but injected DOM remains visible,
    // removing that residue is safe because the text still exactly matches the
    // submitted snapshot checked above.
    if (normalize(readComposer(composer)) === normalize(expectedText)) {
      composer.replaceChildren();
      dispatchInput(composer, "deleteContentBackward");
    }
    return normalize(readComposer(composer)) === "";
  };
  const matchesAny = (element, selectors) => selectors.some((selector) => {
    try {
      return element.matches(selector);
    } catch {
      return false;
    }
  });
  const hasVisibleMatch = (selectors) => selectors.some((selector) =>
    [...document.querySelectorAll(selector)].some((element) => {
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    })
  );
  const messageWasRendered = (submittedText) => {
    const expected = normalize(submittedText).slice(0, 80);
    if (!expected) return false;
    return adapter.userMessageSelectors.some((selector) =>
      [...document.querySelectorAll(selector)].some((element) =>
        normalize(element.innerText || element.textContent).startsWith(expected)
      )
    );
  };
  const isSendButton = (button) => {
    if (!(button instanceof HTMLButtonElement) || button.disabled) return false;
    if (matchesAny(button, adapter.sendSelectors)) return true;
    const label = normalize(`${button.getAttribute("aria-label") || ""} ${button.title || ""}`);
    return /^(send( message| prompt)?|发送(消息|提示)?|提交)$/i.test(label);
  };

  const bridgeKey = "__riptPromptComposerBridge";
  const previousBridge = window[bridgeKey];
  if (previousBridge?.dispose) previousBridge.dispose();

  let disposed = false;
  let submittedSnapshot = null;
  let pollTimer = null;
  let expiryTimer = null;
  const initialPath = location.pathname;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    document.removeEventListener("click", handleClick, true);
    document.removeEventListener("keydown", handleKeydown, true);
    window.clearTimeout(pollTimer);
    window.clearTimeout(expiryTimer);
    if (window[bridgeKey]?.dispose === dispose) delete window[bridgeKey];
  };
  const pollAfterSubmit = () => {
    if (disposed || !submittedSnapshot) return;
    const elapsed = Date.now() - submittedSnapshot.startedAt;
    const composer = findComposer();
    const currentText = normalize(readComposer(composer));
    const expectedText = normalize(submittedSnapshot.text);

    // If the site cleared the editor itself, or the user has already started a
    // different prompt, there is nothing for this bridge to change.
    if (!currentText || currentText !== expectedText) {
      dispose();
      return;
    }

    const routeConfirmed = location.pathname !== submittedSnapshot.path
      && adapter.isConversationPath(location.pathname)
      && !adapter.isConversationPath(submittedSnapshot.path || initialPath);
    const generationConfirmed = hasVisibleMatch(adapter.stopSelectors);
    const messageConfirmed = messageWasRendered(submittedSnapshot.text);

    if (routeConfirmed || generationConfirmed || messageConfirmed) {
      clearComposer(composer, submittedSnapshot.text);
      dispose();
      return;
    }

    if (elapsed >= 15000) {
      dispose();
      return;
    }
    pollTimer = window.setTimeout(pollAfterSubmit, 250);
  };
  const captureSubmit = () => {
    const composer = findComposer();
    const submittedText = readComposer(composer);
    if (!normalize(submittedText)) return;
    submittedSnapshot = {
      text: submittedText,
      path: location.pathname,
      startedAt: Date.now()
    };
    window.clearTimeout(pollTimer);
    pollTimer = window.setTimeout(pollAfterSubmit, 200);
  };
  function handleClick(event) {
    const button = event.target instanceof Element ? event.target.closest("button") : null;
    if (button && isSendButton(button)) captureSubmit();
  }
  function handleKeydown(event) {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.defaultPrevented) return;
    const composer = findComposer();
    if (composer && (event.target === composer || composer.contains(event.target))) captureSubmit();
  }

  document.addEventListener("click", handleClick, true);
  document.addEventListener("keydown", handleKeydown, true);
  expiryTimer = window.setTimeout(dispose, 15 * 60 * 1000);
  window[bridgeKey] = { dispose };

  const deadline = Date.now() + 15000;

  while (Date.now() < deadline) {
    const composer = findComposer();

    if (composer) {
      writeComposer(composer, prompt);
      composer.focus();

      if (normalize(readComposer(composer)) === normalize(prompt)) {
        return true;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 300));
  }

  dispose();
  return false;
}

async function startReverseImageFlow({ tabId, srcUrl, point, imageContext = null, skipEnsure = false, requestId = "" }) {
  const settings = await getBindingSettings();

  const apiKey = settings[STORAGE_KEYS.apiKey];
  const apiUrl = settings[STORAGE_KEYS.apiUrl];
  const model = settings[STORAGE_KEYS.model] || DEFAULT_MODEL;

  if (!apiKey || !apiUrl || !model || !await hasApiOriginAccess(apiUrl)) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return;
    await beginSetupFlow({
      kind: "analyze",
      sourceTabId: tabId,
      sourceWindowId: tab.windowId,
      pendingImage: {
        srcUrl,
        point,
        imageContext,
        requestId
      }
    });
    return;
  }

  if (!skipEnsure) {
    await ensureContentScript(tabId);
  }
  await analyzeImage({
    tabId,
    srcUrl,
    point,
    imageContext,
    requestId,
    apiKey,
    apiUrl,
    model
  });
}

async function handleBindingMessage(message) {
  const apiUrl = String(message.apiUrl || "").trim();
  const apiKey = normalizeApiKey(message.apiKey);
  const model = String(message.model || DEFAULT_MODEL).trim();
  const profileId = String(message.profileId || "").trim();
  const profileName = String(message.profileName || "").trim() || t("defaultProfileName");
  const options = normalizeOptions(message.options);

  if (!apiUrl || !apiKey || !model) {
    throw new Error(t("connectionFieldsRequired"));
  }

  const workingEndpoint = await testApiConnection({ apiKey, apiUrl, model, options });

  const state = await getAppState();
  let profiles = Array.isArray(state.profiles) ? [...state.profiles] : [];
  let activeProfileId = profileId || state.activeProfileId;
  const existingIndex = profiles.findIndex((item) => item.id === activeProfileId);

  const nextProfile = {
    id: existingIndex >= 0 ? profiles[existingIndex].id : createProfileId(),
    name: existingIndex >= 0 ? (profiles[existingIndex].name || profileName) : profileName,
    apiUrl: workingEndpoint,
    apiKey,
    model
  };

  if (existingIndex >= 0) {
    profiles[existingIndex] = { ...profiles[existingIndex], ...nextProfile };
  } else {
    profiles.push(nextProfile);
  }
  activeProfileId = nextProfile.id;

  await chrome.storage.local.set({
    [STORAGE_KEYS.apiUrl]: workingEndpoint,
    [STORAGE_KEYS.apiKey]: apiKey,
    [STORAGE_KEYS.model]: model,
    [STORAGE_KEYS.profiles]: profiles,
    [STORAGE_KEYS.activeProfileId]: activeProfileId,
    [STORAGE_KEYS.options]: options
  });
  await chrome.storage.sync.remove(BINDING_STORAGE_KEYS);

  const setupFlow = await getSetupFlow();
  return {
    ok: true,
    continuationPending: Boolean(setupFlow),
    activeProfileId,
    profiles,
    options,
    message: setupFlow
      ? t("connectionVerifiedSaved")
      : t("connectionSaved")
  };
}

async function handleSaveProfiles(message) {
  const profiles = Array.isArray(message.profiles) ? message.profiles : [];
  const activeProfileId = String(message.activeProfileId || "").trim();
  const options = normalizeOptions(message.options);
  const active = profiles.find((item) => item.id === activeProfileId) || profiles[0] || null;

  const payload = {
    [STORAGE_KEYS.profiles]: profiles,
    [STORAGE_KEYS.activeProfileId]: active?.id || "",
    [STORAGE_KEYS.options]: options
  };

  if (active) {
    payload[STORAGE_KEYS.apiUrl] = String(active.apiUrl || "").trim();
    payload[STORAGE_KEYS.apiKey] = normalizeApiKey(active.apiKey);
    payload[STORAGE_KEYS.model] = String(active.model || "").trim();
  } else {
    payload[STORAGE_KEYS.apiUrl] = "";
    payload[STORAGE_KEYS.apiKey] = "";
    payload[STORAGE_KEYS.model] = "";
  }

  await chrome.storage.local.set(payload);
  return { ok: true, profiles, activeProfileId: active?.id || "", options };
}

async function handleListModels(message) {
  const apiUrl = String(message.apiUrl || "").trim();
  const apiKey = normalizeApiKey(message.apiKey);
  if (!apiUrl || !apiKey) {
    throw new Error(t("fillConnectionFields"));
  }
  if (!isValidApiUrl(apiUrl)) {
    throw new Error(t("invalidApiUrlFormat"));
  }

  const endpoint = normalizeApiUrl(apiUrl);
  const modelsUrl = new URL(endpoint);
  modelsUrl.pathname = "/v1/models";
  modelsUrl.search = "";
  modelsUrl.hash = "";

  const options = await getRuntimeOptions();
  const response = await fetchWithTimeout(modelsUrl.toString(), {
    method: "GET",
    headers: getHeaders(apiKey)
  }, options.connectionTimeoutMs);

  const payload = await parseJsonResponse(response);
  const models = (Array.isArray(payload?.data) ? payload.data : [])
    .map((item) => item?.id)
    .filter(Boolean)
    .sort((a, b) => String(a).localeCompare(String(b)));

  return { ok: true, models };
}

async function getRuntimeOptions() {
  const stored = await chrome.storage.local.get(STORAGE_KEYS.options);
  return normalizeOptions(stored[STORAGE_KEYS.options]);
}

async function getAppState() {
  const settings = await getBindingSettings();
  const stored = await chrome.storage.local.get([
    STORAGE_KEYS.profiles,
    STORAGE_KEYS.activeProfileId,
    STORAGE_KEYS.options
  ]);

  let profiles = Array.isArray(stored[STORAGE_KEYS.profiles])
    ? stored[STORAGE_KEYS.profiles]
    : [];

  if (!profiles.length && hasCompleteBinding(settings)) {
    const migrated = profileFromBinding(settings, t("defaultProfileName"));
    profiles = [migrated];
    await chrome.storage.local.set({
      [STORAGE_KEYS.profiles]: profiles,
      [STORAGE_KEYS.activeProfileId]: migrated.id
    });
    return {
      settings,
      profiles,
      activeProfileId: migrated.id,
      options: normalizeOptions(stored[STORAGE_KEYS.options])
    };
  }

  let activeProfileId = stored[STORAGE_KEYS.activeProfileId] || profiles[0]?.id || "";
  const active = profiles.find((item) => item.id === activeProfileId) || profiles[0] || null;
  if (active && (
    settings[STORAGE_KEYS.apiUrl] !== active.apiUrl
    || settings[STORAGE_KEYS.apiKey] !== active.apiKey
    || settings[STORAGE_KEYS.model] !== active.model
  )) {
    // Prefer legacy binding fields as source of truth when they diverge.
    active.apiUrl = settings[STORAGE_KEYS.apiUrl] || active.apiUrl;
    active.apiKey = settings[STORAGE_KEYS.apiKey] || active.apiKey;
    active.model = settings[STORAGE_KEYS.model] || active.model;
  }

  return {
    settings,
    profiles,
    activeProfileId: active?.id || "",
    options: normalizeOptions(stored[STORAGE_KEYS.options])
  };
}

async function handleSetupContinuation(sender) {
  const settings = await getBindingSettings();
  if (!hasCompleteBinding(settings)) {
    throw new Error(t("connectionIncompleteRetest"));
  }

  const apiUrl = settings[STORAGE_KEYS.apiUrl];
  if (!await hasApiOriginAccess(apiUrl)) {
    throw new Error(t("apiPermissionExpired"));
  }

  const continuation = await continueSetupFlow({
    apiKey: settings[STORAGE_KEYS.apiKey],
    apiUrl,
    model: settings[STORAGE_KEYS.model],
    settingsTabId: sender.tab?.id
  });
  return {
    ok: true,
    resumed: continuation.resumed,
    closeSettings: continuation.closeSettings,
    message: continuation.message
  };
}

async function getBindingSettings() {
  const [localSettings, legacySettings] = await Promise.all([
    chrome.storage.local.get(BINDING_STORAGE_KEYS),
    chrome.storage.sync.get(BINDING_STORAGE_KEYS)
  ]);
  const migrated = {};

  BINDING_STORAGE_KEYS.forEach((key) => {
    if (localSettings[key] === undefined && legacySettings[key] !== undefined) {
      migrated[key] = legacySettings[key];
    }
  });

  const hasLegacySettings = BINDING_STORAGE_KEYS.some(
    (key) => legacySettings[key] !== undefined
  );
  const operations = [];

  if (Object.keys(migrated).length > 0) {
    operations.push(chrome.storage.local.set(migrated));
  }
  if (hasLegacySettings) {
    operations.push(chrome.storage.sync.remove(BINDING_STORAGE_KEYS));
  }
  await Promise.all(operations);

  return { ...legacySettings, ...localSettings, ...migrated };
}

async function testApiConnection({ apiKey, apiUrl, model, options }) {
  const endpoint = normalizeApiUrl(apiUrl);
  const runtimeOptions = options || await getRuntimeOptions();
  const timeoutMs = runtimeOptions.connectionTimeoutMs;

  // Local relays (API Relay etc.) are OpenAI-chat oriented. Probing /v1/models is
  // fast and avoids hanging on unsupported /v1/responses implementations.
  const models = await probeModelsList({
    apiKey,
    endpoint,
    timeoutMs
  });

  if (model && models.length) {
    const wanted = normalizeModelId(model);
    const matched = models.some((id) => normalizeModelId(id) === wanted || id === model);
    if (!matched) {
      throw new Error(t("modelUnavailable"));
    }
  }

  // Optional lightweight chat ping when endpoint is already chat/completions.
  const mode = detectApiMode(endpoint);
  if (mode === "chat") {
    try {
      await testChatCompletions({
        apiKey,
        endpoint,
        model,
        timeoutMs: Math.min(timeoutMs, 20000)
      });
    } catch (error) {
      // Models + auth already passed. Keep the binding even if upstream LLM is slow.
      if (!isEndpointNotFoundError(error)
          && Number(error?.status || 0) !== 401
          && Number(error?.status || 0) !== 403) {
        return endpoint;
      }
      throw error;
    }
  } else if (mode === "responses" && isLocalApiHost(new URL(endpoint).hostname)) {
    // Local /responses often proxies to an unsupported upstream path and hangs.
    // Prefer the chat endpoint after models probe succeeds.
    const chatEndpoint = endpoint.replace(/\/responses\/?$/, "/chat/completions");
    return chatEndpoint;
  } else {
    const resolved = await resolveWorkingEndpoint({
      apiKey,
      endpoint,
      model,
      imageDataUrl: null,
      testOnly: true,
      options: runtimeOptions
    });
    return resolved.endpoint;
  }

  return endpoint;
}

function normalizeModelId(value) {
  return String(value || "").trim().replace(/^[#*]+/, "");
}

async function probeModelsList({ apiKey, endpoint, timeoutMs }) {
  const modelsUrl = new URL(endpoint);
  modelsUrl.pathname = "/v1/models";
  modelsUrl.search = "";
  modelsUrl.hash = "";

  const response = await fetchWithTimeout(modelsUrl.toString(), {
    method: "GET",
    headers: getHeaders(apiKey)
  }, timeoutMs);

  const payload = await parseJsonResponse(response);
  return (Array.isArray(payload?.data) ? payload.data : [])
    .map((item) => item?.id)
    .filter(Boolean);
}

async function resolveWorkingEndpoint({
  apiKey,
  endpoint,
  model,
  imageDataUrl,
  testOnly = false,
  options = null,
  onDelta = null,
  signal = null
}) {
  const runtimeOptions = options || await getRuntimeOptions();
  const mode = detectApiMode(endpoint);
  const attempts = buildEndpointAttempts(endpoint, mode);
  let lastError = null;

  for (const attempt of attempts) {
    try {
      if (signal?.aborted) {
        const abortError = new Error("Aborted");
        abortError.name = "AbortError";
        throw abortError;
      }
      if (testOnly) {
        if (attempt.mode === "anthropic") {
          await testAnthropicMessages({
            apiKey,
            endpoint: attempt.endpoint,
            model,
            timeoutMs: runtimeOptions.connectionTimeoutMs
          });
        } else if (attempt.mode === "chat") {
          await testChatCompletions({
            apiKey,
            endpoint: attempt.endpoint,
            model,
            timeoutMs: runtimeOptions.connectionTimeoutMs
          });
        } else {
          await testResponses({
            apiKey,
            endpoint: attempt.endpoint,
            model,
            timeoutMs: runtimeOptions.connectionTimeoutMs
          });
        }
      } else if (attempt.mode === "anthropic") {
        return {
          endpoint: attempt.endpoint,
          mode: attempt.mode,
          result: await callAnthropicMessages({
            apiKey,
            endpoint: attempt.endpoint,
            model,
            imageDataUrl,
            timeoutMs: runtimeOptions.analysisTimeoutMs,
            stream: shouldUseStreaming(attempt.endpoint, runtimeOptions),
            onDelta,
            signal
          })
        };
      } else if (attempt.mode === "chat") {
        return {
          endpoint: attempt.endpoint,
          mode: attempt.mode,
          result: await callChatCompletions({
            apiKey,
            endpoint: attempt.endpoint,
            model,
            imageDataUrl,
            timeoutMs: runtimeOptions.analysisTimeoutMs,
            stream: shouldUseStreaming(attempt.endpoint, runtimeOptions),
            onDelta,
            signal
          })
        };
      } else {
        return {
          endpoint: attempt.endpoint,
          mode: attempt.mode,
          result: await callResponses({
            apiKey,
            endpoint: attempt.endpoint,
            model,
            imageDataUrl,
            timeoutMs: runtimeOptions.analysisTimeoutMs,
            stream: shouldUseStreaming(attempt.endpoint, runtimeOptions),
            onDelta,
            signal
          })
        };
      }

      return {
        endpoint: attempt.endpoint,
        mode: attempt.mode
      };
    } catch (error) {
      lastError = error;
      if (error?.name === "AbortError") throw error;
      if (!isEndpointNotFoundError(error)) {
        throw error;
      }
    }
  }

  throw lastError || new Error(t("apiUrlNotFound"));
}

async function analyzeImage({ tabId, srcUrl, point, imageContext, apiKey, apiUrl, model, requestId = "" }) {
  const session = beginTabAnalysis(tabId);
  const isCurrent = () => isTabAnalysisCurrent(tabId, session.id);
  const jobId = String(requestId || session.id);

  await notifyTab(tabId, jobId, {
    type: "RIPT_SHOW_PROGRESS",
    percent: 8,
    label: t("progressPrepareImage"),
    point,
    force: true
  });
  if (!isCurrent()) return;

  let options = DEFAULT_OPTIONS;
  try {
    options = await getRuntimeOptions();
    await notifyTab(tabId, jobId, {
      type: "RIPT_SHOW_PROGRESS",
      percent: 22,
      label: t("progressConvertImage"),
      point
    });
    if (!isCurrent()) return;

    const imageDataUrl = await withDeadline(
      resolveImageDataUrl({
        tabId,
        srcUrl,
        imageContext,
        options
      }),
      Math.min(options.connectionTimeoutMs || 20000, 45000),
      t("requestTimeoutSeconds", [Math.round(Math.min(options.connectionTimeoutMs || 20000, 45000) / 1000)])
    );
    if (!isCurrent()) return;

    await notifyTab(tabId, jobId, {
      type: "RIPT_SHOW_PROGRESS",
      percent: 58,
      label: t("progressRequestAnalysis"),
      point
    });
    if (!isCurrent()) return;

    let streamedOnce = false;
    const analysisMs = options.analysisTimeoutMs || DEFAULT_OPTIONS.analysisTimeoutMs;
    const result = await withDeadline(
      reverseImagePrompt({
        apiKey,
        apiUrl,
        model,
        imageDataUrl,
        options,
        signal: session.controller.signal,
        onDelta: async (text) => {
          if (!isCurrent()) return;
          streamedOnce = true;
          await notifyTab(tabId, jobId, {
            type: "RIPT_SHOW_STREAM",
            text,
            srcUrl,
            point
          });
        }
      }),
      analysisMs,
      t("requestTimeoutSeconds", [Math.round(analysisMs / 1000)]),
      () => session.controller.abort()
    );
    if (!isCurrent()) return;

    await notifyTab(tabId, jobId, {
      type: "RIPT_SHOW_PROGRESS",
      percent: 92,
      label: t("progressPrepareResult"),
      point
    });
    if (!isCurrent()) return;

    await notifyTab(tabId, jobId, {
      type: "RIPT_SHOW_RESULT",
      result,
      srcUrl,
      point,
      streamed: streamedOnce
    });
  } catch (error) {
    if (!isCurrent()) {
      // Still publish so the page can recover if messaging died mid-flight.
      await publishJobEvent(jobId, {
        type: "RIPT_SHOW_ERROR",
        message: normalizeError(error),
        point
      }).catch(() => null);
      return;
    }
    if (error?.name === "AbortError" || session.controller.signal.aborted) {
      await notifyTab(tabId, jobId, {
        type: "RIPT_SHOW_ERROR",
        message: t("analysisTimeoutDetailed", [Math.round((options?.analysisTimeoutMs || DEFAULT_OPTIONS.analysisTimeoutMs) / 1000)]),
        point
      });
      return;
    }
    await notifyTab(tabId, jobId, {
      type: "RIPT_SHOW_ERROR",
      message: normalizeError(error),
      point
    });
  } finally {
    session.controller.abort();
    endTabAnalysis(tabId, session.id);
  }
}

async function withDeadline(promise, timeoutMs, timeoutMessage, onTimeout = null) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          try {
            onTimeout?.();
          } catch {
            // ignore
          }
          reject(new Error(timeoutMessage || t("requestTimeoutSeconds", [Math.round(timeoutMs / 1000)])));
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function publishJobEvent(requestId, payload) {
  const id = String(requestId || "").trim();
  if (!id) return;
  await chrome.storage.local.set({
    [`ript_job_${id}`]: {
      requestId: id,
      ...payload,
      ts: Date.now()
    }
  });
}

async function notifyTab(tabId, requestId, message) {
  await publishJobEvent(requestId, message).catch(() => null);
  let delivered = false;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    delivered = await deliverToTab(tabId, {
      ...message,
      requestId
    });
    if (delivered) break;
    await new Promise((resolve) => setTimeout(resolve, 60 * (attempt + 1)));
  }
  return delivered;
}

function beginTabAnalysis(tabId) {
  const previous = tabAnalysisSessions.get(tabId);
  previous?.controller.abort();
  const session = {
    id: `${tabId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    controller: new AbortController()
  };
  tabAnalysisSessions.set(tabId, session);
  return session;
}

function isTabAnalysisCurrent(tabId, sessionId) {
  return tabAnalysisSessions.get(tabId)?.id === sessionId;
}

function endTabAnalysis(tabId, sessionId) {
  const current = tabAnalysisSessions.get(tabId);
  if (current?.id === sessionId) {
    tabAnalysisSessions.delete(tabId);
  }
}

function invalidateTabAnalysis(tabId) {
  const current = tabAnalysisSessions.get(tabId);
  if (!current) return;
  current.controller.abort();
  tabAnalysisSessions.delete(tabId);
}

function isSupportedPage(url) {
  return /^https?:\/\//i.test(String(url || ""));
}

async function ensureContentScript(tabId) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await chrome.tabs.sendMessage(tabId, { type: "RIPT_PING" });
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
    }
  }

  // Prefer not to reinject if our script is already present — reinject disposes UI mid-analysis.
  try {
    const probe = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => Boolean(window.__riptContentLoaded)
    });
    if (probe?.[0]?.result) {
      await new Promise((resolve) => setTimeout(resolve, 80));
      try {
        await chrome.tabs.sendMessage(tabId, { type: "RIPT_PING" });
        return true;
      } catch {
        // fall through to reinject
      }
    }
  } catch {
    // continue to inject
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"]
    });
  } catch {
    return false;
  }

  await new Promise((resolve) => setTimeout(resolve, 80));
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await chrome.tabs.sendMessage(tabId, { type: "RIPT_PING" });
      return true;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50 * (attempt + 1)));
    }
  }
  return false;
}

async function sendToTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (error) {
    const ready = await ensureContentScript(tabId);
    if (!ready) throw error;
    return chrome.tabs.sendMessage(tabId, message);
  }
}

async function deliverToTab(tabId, message) {
  try {
    await sendToTab(tabId, message);
    return true;
  } catch {
    try {
      await ensureContentScript(tabId);
      await chrome.tabs.sendMessage(tabId, message);
      return true;
    } catch {
      return false;
    }
  }
}

async function sendProgress(tabId, point, percent, label) {
  await deliverToTab(tabId, {
    type: "RIPT_SHOW_PROGRESS",
    percent,
    label,
    point,
    force: percent <= 10
  });
}

async function getLastImageContext(tabId) {
  try {
    const response = await chrome.tabs.sendMessage(tabId, {
      type: "RIPT_GET_LAST_CONTEXT_POINT"
    });
    if (response?.point) {
      return {
        point: response.point,
        imageRect: response.imageRect || null,
        viewport: response.viewport || null
      };
    }
  } catch {
    // Use the default point below if the page did not answer in time.
  }

  return {
    point: { x: 120, y: 120 },
    imageRect: null,
    viewport: null
  };
}

async function resolveImageDataUrl({ tabId, srcUrl, imageContext, options }) {
  const runtimeOptions = options || await getRuntimeOptions();
  try {
    return await imageUrlToDataUrl(srcUrl, runtimeOptions);
  } catch (directReadError) {
    try {
      return await captureSelectedImageRegion(tabId, imageContext, runtimeOptions);
    } catch {
      throw directReadError;
    }
  }
}

async function captureSelectedImageRegion(tabId, imageContext, options) {
  const rect = imageContext?.imageRect;
  const viewport = imageContext?.viewport;
  const windowId = imageContext?.windowId;
  if (!rect || !viewport || !Number.isInteger(windowId)) {
    throw new Error(t("capturePositionMissing"));
  }
  if (!(viewport.width > 0 && viewport.height > 0 && rect.width > 0 && rect.height > 0)) {
    throw new Error(t("selectedImageNotVisible"));
  }

  const tab = await chrome.tabs.get(tabId);
  if (!tab?.active || tab.windowId !== windowId) {
    throw new Error(t("selectedTabNotForeground"));
  }

  await sendToTab(tabId, {
    type: "RIPT_SET_CAPTURE_VISIBILITY",
    hidden: true
  });
  await new Promise((resolve) => setTimeout(resolve, 50));

  let screenshotDataUrl;
  try {
    screenshotDataUrl = await chrome.tabs.captureVisibleTab(windowId, {
      format: "png"
    });
  } finally {
    await sendToTab(tabId, {
      type: "RIPT_SET_CAPTURE_VISIBILITY",
      hidden: false
    }).catch(() => null);
  }
  const screenshotResponse = await fetch(screenshotDataUrl);
  const screenshotBlob = await screenshotResponse.blob();
  const bitmap = await createImageBitmap(screenshotBlob);

  try {
    const scaleX = bitmap.width / viewport.width;
    const scaleY = bitmap.height / viewport.height;
    const sourceLeft = Math.max(0, Math.round(rect.left * scaleX));
    const sourceTop = Math.max(0, Math.round(rect.top * scaleY));
    const sourceRight = Math.min(bitmap.width, Math.round(rect.right * scaleX));
    const sourceBottom = Math.min(bitmap.height, Math.round(rect.bottom * scaleY));
    const sourceWidth = sourceRight - sourceLeft;
    const sourceHeight = sourceBottom - sourceTop;
    if (sourceWidth < 2 || sourceHeight < 2) {
      throw new Error(t("selectedRegionOutsideViewport"));
    }

    const canvas = new OffscreenCanvas(sourceWidth, sourceHeight);
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) {
      throw new Error(t("cropCanvasUnavailable"));
    }
    context.drawImage(
      bitmap,
      sourceLeft,
      sourceTop,
      sourceWidth,
      sourceHeight,
      0,
      0,
      sourceWidth,
      sourceHeight
    );
    const runtimeOptions = options || await getRuntimeOptions();
    const croppedBlob = await canvas.convertToBlob({
      type: "image/jpeg",
      quality: runtimeOptions.imageMode === "original" ? 0.92 : runtimeOptions.imageQuality
    });
    if (runtimeOptions.imageMode === "original") {
      const base64 = await blobToBase64(croppedBlob);
      return `data:image/jpeg;base64,${base64}`;
    }
    const recompressed = await compressImageBlob(croppedBlob, runtimeOptions).catch(() => null);
    if (recompressed) return recompressed;
    const base64 = await blobToBase64(croppedBlob);
    return `data:image/jpeg;base64,${base64}`;
  } finally {
    bitmap.close();
  }
}

async function imageUrlToDataUrl(url, options) {
  const runtimeOptions = options || await getRuntimeOptions();
  if (url.startsWith("data:image/")) {
    if (runtimeOptions.imageMode === "original") return url;
    const response = await fetch(url);
    const blob = await response.blob();
    const compressed = await compressImageBlob(blob, runtimeOptions).catch(() => null);
    return compressed || url;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  let response;
  try {
    response = await fetch(url, {
      credentials: "include",
      cache: "force-cache",
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error(t("imageReadHttpError", [response.status]));
    }
    const blob = await response.blob();
    clearTimeout(timer);
    const maxBytes = 8 * 1024 * 1024;
    if (blob.size > maxBytes && runtimeOptions.imageMode === "original") {
      throw new Error(t("imageOver8MB"));
    }
    if (blob.size > maxBytes * 3) {
      throw new Error(t("imageOver8MB"));
    }

    const mimeType = blob.type || "image/png";
    if (runtimeOptions.imageMode === "original") {
      const base64 = await blobToBase64(blob);
      return `data:${mimeType};base64,${base64}`;
    }

    const compressed = await compressImageBlob(blob, runtimeOptions).catch(() => null);
    if (compressed) return compressed;

    const base64 = await blobToBase64(blob);
    return `data:${mimeType};base64,${base64}`;
  } catch (error) {
    if (error?.name === "AbortError" || /aborted/i.test(error?.message || "")) {
      throw new Error(t("requestTimeoutSeconds", [8]));
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function compressImageBlob(blob, options) {
  const runtimeOptions = options || await getRuntimeOptions();
  const bitmap = await createImageBitmap(blob);
  const maxSide = runtimeOptions.imageMaxSide;
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));

  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext("2d");
  if (!context) return null;

  context.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();

  const outputBlob = await canvas.convertToBlob({
    type: "image/jpeg",
    quality: runtimeOptions.imageQuality
  });

  const base64 = await blobToBase64(outputBlob);
  return `data:image/jpeg;base64,${base64}`;
}

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;

  for (let index = 0; index < bytes.length; index += chunkSize) {
    const chunk = bytes.subarray(index, index + chunkSize);
    binary += String.fromCharCode(...chunk);
  }

  return btoa(binary);
}

async function reverseImagePrompt({ apiKey, apiUrl, model, imageDataUrl, options, onDelta, signal }) {
  const runtimeOptions = options || await getRuntimeOptions();
  const endpoint = normalizeApiUrl(apiUrl);
  const resolved = await resolveWorkingEndpoint({
    apiKey,
    endpoint,
    model,
    imageDataUrl,
    testOnly: false,
    options: runtimeOptions,
    onDelta,
    signal
  });
  return resolved.result;
}

async function rewriteJsonPrompt({ apiKey, apiUrl, model, currentJson, rewriteTarget }) {
  const endpoint = normalizeApiUrl(apiUrl);
  const mode = detectApiMode(endpoint);
  const options = await getRuntimeOptions();

  if (mode === "anthropic") {
    return rewriteJsonWithAnthropicMessages({
      apiKey,
      endpoint,
      model,
      currentJson,
      rewriteTarget,
      timeoutMs: options.analysisTimeoutMs
    });
  }

  if (mode === "chat") {
    return rewriteJsonWithChatCompletions({
      apiKey,
      endpoint,
      model,
      currentJson,
      rewriteTarget,
      timeoutMs: options.analysisTimeoutMs
    });
  }

  return rewriteJsonWithResponses({
    apiKey,
    endpoint,
    model,
    currentJson,
    rewriteTarget,
    timeoutMs: options.analysisTimeoutMs
  });
}

async function rewriteJsonWithResponses({ apiKey, endpoint, model, currentJson, rewriteTarget, timeoutMs }) {
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: getHeaders(apiKey),
    body: JSON.stringify({
      model,
      input: [
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: getRewritePrompt({ currentJson, rewriteTarget })
            }
          ]
        }
      ],
      max_output_tokens: 1400
    })
  }, timeoutMs || DEFAULT_OPTIONS.analysisTimeoutMs);

  const payload = await parseJsonResponse(response);
  return cleanupJsonText(extractResponsesText(payload));
}

async function rewriteJsonWithChatCompletions({ apiKey, endpoint, model, currentJson, rewriteTarget, timeoutMs }) {
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: getHeaders(apiKey),
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "user",
          content: getRewritePrompt({ currentJson, rewriteTarget })
        }
      ],
      max_tokens: 1400
    })
  }, timeoutMs || DEFAULT_OPTIONS.analysisTimeoutMs);

  const payload = await parseJsonResponse(response);
  return cleanupJsonText(payload?.choices?.[0]?.message?.content || "");
}

async function rewriteJsonWithAnthropicMessages({ apiKey, endpoint, model, currentJson, rewriteTarget, timeoutMs }) {
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: getAnthropicHeaders(apiKey),
    body: JSON.stringify({
      model,
      max_tokens: 1400,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: getRewritePrompt({ currentJson, rewriteTarget })
            }
          ]
        }
      ]
    })
  }, timeoutMs || DEFAULT_OPTIONS.analysisTimeoutMs);

  const payload = await parseJsonResponse(response);
  return cleanupJsonText(extractAnthropicText(payload));
}

async function testResponses({ apiKey, endpoint, model, timeoutMs }) {
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: getHeaders(apiKey),
    body: JSON.stringify({
      model,
      input: [
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: t("connectionTestPrompt")
            }
          ]
        }
      ],
      max_output_tokens: 16
    })
  }, timeoutMs || DEFAULT_OPTIONS.connectionTimeoutMs);

  await parseJsonResponse(response);
}

async function testChatCompletions({ apiKey, endpoint, model, timeoutMs }) {
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: getHeaders(apiKey),
    body: JSON.stringify({
      model,
      messages: [
        {
          role: "user",
          content: t("connectionTestPrompt")
        }
      ],
      max_tokens: 16
    })
  }, timeoutMs || DEFAULT_OPTIONS.connectionTimeoutMs);

  await parseJsonResponse(response);
}

async function testAnthropicMessages({ apiKey, endpoint, model, timeoutMs }) {
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: getAnthropicHeaders(apiKey),
    body: JSON.stringify({
      model,
      max_tokens: 16,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: t("connectionTestPrompt")
            }
          ]
        }
      ]
    })
  }, timeoutMs || DEFAULT_OPTIONS.connectionTimeoutMs);

  await parseJsonResponse(response);
}

function normalizeApiUrl(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) {
    throw new Error(t("enterApiUrlFirst"));
  }

  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(t("invalidApiUrlFormat"));
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(t("invalidApiUrlFormat"));
  }
  if (url.username || url.password) {
    throw new Error(t("apiUrlCredentialsForbidden"));
  }

  url.hash = "";
  url.search = "";
  url.pathname = url.pathname.replace(/\/+$/, "");

  // Local OpenAI-compatible relays rarely implement Responses well.
  // Prefer chat completions to avoid hung connection tests.
  if (isLocalApiHost(url.hostname) && /\/responses\/?$/.test(url.pathname)) {
    url.pathname = url.pathname.replace(/\/responses\/?$/, "/chat/completions");
  }

  if (!url.pathname || url.pathname === "/") {
    if (isAnthropicEndpoint(url.toString())) {
      url.pathname = "/v1/messages";
    } else {
      url.pathname = isOfficialOpenAIEndpoint(url.toString()) ? "/v1/responses" : "/v1/chat/completions";
    }
  } else if (url.pathname === "/v1") {
    if (isAnthropicEndpoint(url.toString())) {
      url.pathname = "/v1/messages";
    } else {
      url.pathname = isOfficialOpenAIEndpoint(url.toString()) ? "/v1/responses" : "/v1/chat/completions";
    }
  }

  return url.toString();
}

function detectApiMode(endpoint) {
  if (isAnthropicEndpoint(endpoint) || endpoint.includes("/messages")) return "anthropic";
  return endpoint.includes("/chat/completions") ? "chat" : "responses";
}

function buildEndpointAttempts(endpoint, mode) {
  if (mode === "anthropic") {
    return [{ endpoint, mode }];
  }

  if (mode === "chat") {
    return [{ endpoint, mode }];
  }

  // Always try the user-provided endpoint first, then fall back.
  const fallback = endpoint.replace(/\/responses\/?$/, "/chat/completions");
  const attempts = [{ endpoint, mode: "responses" }];
  if (fallback !== endpoint) {
    attempts.push({
      endpoint: fallback,
      mode: "chat"
    });
  }
  return attempts;
}

function shouldUseStreaming(endpoint, options) {
  if (!options?.preferStreaming) return false;
  try {
    // Local relays + some vision upstreams often break mid-stream.
    if (isLocalApiHost(new URL(endpoint).hostname)) return false;
  } catch {
    return false;
  }
  return true;
}

function isUsablePromptJson(text) {
  try {
    const parsed = JSON.parse(cleanupJsonText(text));
    return Boolean(
      parsed
      && typeof parsed === "object"
      && !Array.isArray(parsed)
      && Object.keys(parsed).length > 0
    );
  } catch {
    return false;
  }
}

function isOfficialOpenAIEndpoint(endpoint) {
  try {
    const hostname = new URL(endpoint).hostname;
    return hostname === "api.openai.com";
  } catch {
    return false;
  }
}

function isAnthropicEndpoint(endpoint) {
  try {
    const hostname = new URL(endpoint).hostname;
    return hostname === "api.anthropic.com" || hostname.endsWith(".anthropic.com");
  } catch {
    return false;
  }
}

function isEndpointNotFoundError(error) {
  return error?.status === 404 || /HTTP 404|not found|不存在/i.test(error?.message || "");
}

async function callResponses({ apiKey, endpoint, model, imageDataUrl, timeoutMs, stream, onDelta, signal }) {
  const body = {
    model,
    input: [
      {
        role: "user",
        content: [
          {
            type: "input_text",
            text: getPromptText()
          },
          {
            type: "input_image",
            image_url: imageDataUrl
          }
        ]
      }
    ],
    max_output_tokens: 1800
  };

  if (stream && onDelta) {
    let response = null;
    try {
      body.stream = true;
      response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: getHeaders(apiKey),
        body: JSON.stringify(body),
        signal
      }, timeoutMs || DEFAULT_OPTIONS.analysisTimeoutMs);

      if (!response.ok) {
        await parseJsonResponse(response);
        response = null;
      } else {
        const text = await readOpenAIResponsesStream(response, onDelta);
        if (isUsablePromptJson(text)) return parseAIResponse(text);
      }
    } catch (error) {
      if (!isRetriableStreamError(error)) throw error;
    } finally {
      releaseFetchTimeout(response);
    }
  }

  delete body.stream;
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: getHeaders(apiKey),
    body: JSON.stringify(body),
    signal
  }, timeoutMs || DEFAULT_OPTIONS.analysisTimeoutMs);

  const payload = await parseJsonResponse(response);
  return parseAIResponse(extractResponsesText(payload));
}

async function callChatCompletions({ apiKey, endpoint, model, imageDataUrl, timeoutMs, stream, onDelta, signal }) {
  const body = {
    model,
    temperature: 0.2,
    response_format: {
      type: "json_object"
    },
    messages: [
      {
        role: "system",
        content: t("chatSystemPrompt")
      },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: getPromptText()
          },
          {
            type: "image_url",
            image_url: {
              url: imageDataUrl,
              detail: "low"
            }
          }
        ]
      }
    ],
    max_tokens: 1200
  };

  if (stream && onDelta) {
    let response = null;
    try {
      body.stream = true;
      // json_object + stream is flaky on many vision proxies.
      delete body.response_format;
      response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: getHeaders(apiKey),
        body: JSON.stringify(body),
        signal
      }, timeoutMs || DEFAULT_OPTIONS.analysisTimeoutMs);

      if (!response.ok) {
        await parseJsonResponse(response);
        response = null;
      } else {
        const text = await readChatCompletionsStream(response, onDelta);
        if (isUsablePromptJson(text)) return parseAIResponse(text);
      }
    } catch (error) {
      if (!isRetriableStreamError(error)) throw error;
    } finally {
      releaseFetchTimeout(response);
    }
  }

  delete body.stream;
  body.response_format = { type: "json_object" };
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: getHeaders(apiKey),
    body: JSON.stringify(body),
    signal
  }, timeoutMs || DEFAULT_OPTIONS.analysisTimeoutMs);

  const payload = await parseJsonResponse(response);
  const text = payload?.choices?.[0]?.message?.content || "";
  if (!isUsablePromptJson(text) && !String(text || "").trim()) {
    throw new Error(t("aiReturnedNoContent"));
  }
  return parseAIResponse(text);
}

async function callAnthropicMessages({ apiKey, endpoint, model, imageDataUrl, timeoutMs, stream, onDelta, signal }) {
  const image = parseDataImageUrl(imageDataUrl);
  const body = {
    model,
    max_tokens: 1800,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: getPromptText()
          },
          {
            type: "image",
            source: {
              type: "base64",
              media_type: image.mediaType,
              data: image.base64
            }
          }
        ]
      }
    ]
  };

  if (stream && onDelta) {
    let response = null;
    try {
      body.stream = true;
      response = await fetchWithTimeout(endpoint, {
        method: "POST",
        headers: getAnthropicHeaders(apiKey),
        body: JSON.stringify(body),
        signal
      }, timeoutMs || DEFAULT_OPTIONS.analysisTimeoutMs);

      if (!response.ok) {
        await parseJsonResponse(response);
        response = null;
      } else {
        const text = await readAnthropicStream(response, onDelta);
        if (isUsablePromptJson(text)) return parseAIResponse(text);
      }
    } catch (error) {
      if (!isRetriableStreamError(error)) throw error;
    } finally {
      releaseFetchTimeout(response);
    }
  }

  delete body.stream;
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: getAnthropicHeaders(apiKey),
    body: JSON.stringify(body),
    signal
  }, timeoutMs || DEFAULT_OPTIONS.analysisTimeoutMs);

  const payload = await parseJsonResponse(response);
  return parseAIResponse(extractAnthropicText(payload));
}

function isRetriableStreamError(error) {
  const message = String(error?.message || "");
  return error?.status === 400
    || error?.status === 404
    || /stream|unsupported|not support|unknown field|interrupted|中断|incomplete|unexpected end|json/i.test(message);
}

async function readSseEvents(response, onEvent) {
  if (!response.body) {
    throw new Error(t("aiReturnedNoContent"));
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let sawError = "";

  try {
    while (true) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (response?.riptDidTimeout?.() || error?.name === "AbortError" || /aborted/i.test(error?.message || "")) {
          throw new Error(t("requestTimeoutSeconds", [
            Math.round((response?.riptTimeoutMs || DEFAULT_OPTIONS.analysisTimeoutMs) / 1000)
          ]));
        }
        throw error;
      }
      const { done, value } = chunk;
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split(/\n\n/);
      buffer = chunks.pop() || "";
      for (const part of chunks) {
        const dataLines = part
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim());
        if (!dataLines.length) continue;
        const data = dataLines.join("\n");
        if (!data) continue;
        if (data === "[DONE]") {
          try {
            await reader.cancel();
          } catch {
            // ignore
          }
          buffer = "";
          // End of SSE: do not wait for TCP close (local relays often hold the socket).
          if (sawError) {
            const error = new Error(sawError);
            error.code = "stream_error";
            throw error;
          }
          return;
        }
        try {
          const payload = JSON.parse(data);
          if (payload?.error) {
            const err = payload.error;
            sawError = typeof err === "string"
              ? err
              : String(err?.message || JSON.stringify(err));
            continue;
          }
          onEvent(payload);
          const finishReason = payload?.choices?.[0]?.finish_reason
            || payload?.choices?.[0]?.delta?.finish_reason
            || "";
          if (finishReason && finishReason !== "null") {
            try {
              await reader.cancel();
            } catch {
              // ignore
            }
            if (sawError) {
              const error = new Error(sawError);
              error.code = "stream_error";
              throw error;
            }
            return;
          }
        } catch (error) {
          if (error?.code === "stream_error") throw error;
          // Ignore malformed SSE payloads from some proxies.
        }
      }
    }
  } finally {
    releaseFetchTimeout(response);
  }

  if (sawError) {
    const error = new Error(sawError);
    error.code = "stream_error";
    throw error;
  }
}

async function readChatCompletionsStream(response, onDelta) {
  let text = "";
  await readSseEvents(response, (payload) => {
    const delta = payload?.choices?.[0]?.delta?.content
      || payload?.choices?.[0]?.message?.content
      || "";
    if (!delta) return;
    text += delta;
    onDelta?.(text);
  });
  return text;
}

async function readOpenAIResponsesStream(response, onDelta) {
  let text = "";
  await readSseEvents(response, (payload) => {
    const type = String(payload?.type || "");
    let delta = "";
    if (type.includes("output_text.delta")) {
      delta = payload?.delta || payload?.text || "";
    } else if (payload?.delta?.text) {
      delta = payload.delta.text;
    } else if (typeof payload?.delta === "string") {
      delta = payload.delta;
    }
    if (!delta) return;
    text += delta;
    onDelta?.(text);
  });
  return text;
}

async function readAnthropicStream(response, onDelta) {
  let text = "";
  await readSseEvents(response, (payload) => {
    if (payload?.type === "content_block_delta") {
      const delta = payload?.delta?.text || "";
      if (!delta) return;
      text += delta;
      onDelta?.(text);
    }
  });
  return text;
}

function getHeaders(apiKey) {
  return {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${apiKey}`
  };
}

function getAnthropicHeaders(apiKey) {
  return {
    "Content-Type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01"
  };
}

function releaseFetchTimeout(response) {
  try {
    response?.riptReleaseTimeout?.();
  } catch {
    // ignore
  }
  if (response) response.riptReleaseTimeout = null;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_OPTIONS.analysisTimeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  let released = false;
  const externalSignal = options.signal || null;
  const onExternalAbort = () => controller.abort();

  if (externalSignal) {
    if (externalSignal.aborted) {
      const abortError = new Error("Aborted");
      abortError.name = "AbortError";
      throw abortError;
    }
    externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  const release = () => {
    if (released) return;
    released = true;
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  };

  // Keep this timer until the body is fully consumed. Clearing it when headers
  // arrive caused "API finished in logs but extension hung forever" hangs.
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  try {
    const { signal: _ignored, ...rest } = options;
    const response = await fetch(url, {
      ...rest,
      signal: controller.signal
    });
    response.riptReleaseTimeout = release;
    response.riptDidTimeout = () => timedOut;
    response.riptTimeoutMs = timeoutMs;
    return response;
  } catch (error) {
    release();
    if (externalSignal?.aborted && !timedOut) {
      const abortError = new Error("Aborted");
      abortError.name = "AbortError";
      throw abortError;
    }
    if (timedOut || error?.name === "AbortError" || /aborted/i.test(error?.message || "")) {
      throw new Error(t("requestTimeoutSeconds", [Math.round(timeoutMs / 1000)]));
    }
    if (/Failed to fetch|NetworkError|network error/i.test(error?.message || "")) {
      throw new Error(t("networkConnectionFailed"));
    }
    throw error;
  }
}

async function parseJsonResponse(response) {
  try {
    let payload = {};
    try {
      payload = await response.json();
    } catch (error) {
      if (response?.riptDidTimeout?.() || error?.name === "AbortError" || /aborted/i.test(error?.message || "")) {
        throw new Error(t("requestTimeoutSeconds", [
          Math.round((response?.riptTimeoutMs || DEFAULT_OPTIONS.analysisTimeoutMs) / 1000)
        ]));
      }
      payload = {};
    }
    if (!response.ok) {
      const details = payload?.error && typeof payload.error === "object"
        ? payload.error
        : payload;
      const message = details?.message || t("aiRequestHttpError", [response.status]);
      const error = new Error(message);
      error.status = response.status;
      error.code = details?.code || "";
      error.type = details?.type || "";
      error.requestId = response.headers.get("x-request-id")
        || response.headers.get("request-id")
        || details?.request_id
        || payload?.request_id
        || "";
      throw error;
    }
    return payload;
  } finally {
    releaseFetchTimeout(response);
  }
}

function getPromptText() {
  return t("analysisPrompt");
}

function getRewritePrompt({ currentJson, rewriteTarget }) {
  return t("rewritePromptTemplate", [rewriteTarget, currentJson]);
}

function cleanupJsonText(text) {
  const trimmed = String(text || "").trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return (fenced?.[1] || trimmed).trim();
}

function parseDataImageUrl(dataUrl) {
  const match = String(dataUrl || "").match(/^data:([^;,]+);base64,(.+)$/);
  if (!match) {
    throw new Error(t("claudeImageConversionFailed"));
  }

  return {
    mediaType: match[1] || "image/jpeg",
    base64: match[2]
  };
}

function extractResponsesText(payload) {
  if (payload.output_text) return payload.output_text;

  const parts = [];
  for (const item of payload.output || []) {
    for (const content of item.content || []) {
      if (content.type === "output_text" && content.text) {
        parts.push(content.text);
      }
    }
  }

  return parts.join("\n").trim();
}

function extractAnthropicText(payload) {
  const parts = [];
  for (const content of payload?.content || []) {
    if (content?.type === "text" && content.text) {
      parts.push(content.text);
    }
  }
  return parts.join("\n").trim();
}

function parseAIResponse(text) {
  if (!text) {
    throw new Error(t("aiReturnedNoContent"));
  }

  return { json: cleanupJsonText(text) };
}

function normalizeError(error) {
  const message = error?.message || t("unknownError");
  const status = Number(error?.status || 0);
  const code = String(error?.code || "");
  const type = String(error?.type || "");
  const details = `${code} ${type} ${message}`;
  const requestHint = error?.requestId ? t("requestIdHint", [error.requestId]) : "";

  if (status === 401
      || /authentication|unauthorized|incorrect api key|invalid api key|api key.*invalid|鉴权失败|密钥无效/i.test(details)) {
    return `${t("authenticationFailed")}${requestHint}`;
  }
  if (status === 403
      || /permission denied|forbidden|access denied|insufficient permission|权限不足|无权访问/i.test(details)) {
    return `${t("permissionDeniedError")}${requestHint}`;
  }
  if (/model.*(not found|invalid|does not exist|not available)|invalid.*model|模型.*(不存在|未开通|不可用|无效)/i.test(details)) {
    return `${t("modelUnavailable")}${requestHint}`;
  }
  if (/rate limit|quota|429|额度不足|请求过于频繁/i.test(details)) {
    return t("rateLimitError");
  }
  if (/无可用渠道|distributor|channel/i.test(message)) {
    return t("channelUnavailable");
  }
  if (/image.*too large|request entity too large|payload too large|图片过大/i.test(details)) {
    return t("imageTooLarge");
  }
  if (status === 404 || /HTTP 404|endpoint.*not found|接口.*不存在/i.test(details)) {
    return t("apiEndpointNotFound");
  }
  if (/Failed to fetch|NetworkError/i.test(message)) {
    return t("networkConnectionFailed");
  }
  if (/aborted|abort|请求超时|连接中断/i.test(message)) {
    return t("analysisTimeoutDetailed");
  }
  return `${message}${requestHint}`;
}
