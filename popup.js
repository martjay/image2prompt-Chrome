function localizeDocument() {
  const uiLocale = chrome.i18n.getMessage("@@ui_locale") || "en";
  document.documentElement.lang = uiLocale.replace(/_/g, "-");
  document.querySelectorAll("[data-i18n]").forEach((element) => {
    element.textContent = t(element.dataset.i18n);
  });
  document.querySelectorAll("[data-i18n-placeholder]").forEach((element) => {
    element.setAttribute("placeholder", t(element.dataset.i18nPlaceholder));
  });
  document.querySelectorAll("[data-i18n-aria-label]").forEach((element) => {
    element.setAttribute("aria-label", t(element.dataset.i18nAriaLabel));
  });
}

localizeDocument();

const apiUrlInput = document.querySelector("#apiUrl");
const apiKeyInput = document.querySelector("#apiKey");
const modelInput = document.querySelector("#modelName");
const modelList = document.querySelector("#modelList");
const profileSelect = document.querySelector("#profileSelect");
const profileNameInput = document.querySelector("#profileName");
const connectionForm = document.querySelector("#connectionForm");
const statusEl = document.querySelector("#status");
const saveButton = document.querySelector("#saveKey");
const clearButton = document.querySelector("#clearKey");
const toggleKeyButton = document.querySelector("#toggleKey");
const connectionStateEl = document.querySelector("#connectionState");
const completionNoteEl = document.querySelector("#completionNote");
const completionTitleEl = document.querySelector("#completionTitle");
const completionHintEl = document.querySelector("#completionHint");
const addProfileButton = document.querySelector("#addProfile");
const deleteProfileButton = document.querySelector("#deleteProfile");
const refreshModelsButton = document.querySelector("#refreshModels");
const exportConfigButton = document.querySelector("#exportConfig");
const importConfigButton = document.querySelector("#importConfig");
const importFileInput = document.querySelector("#importFile");
const imageModeInput = document.querySelector("#imageMode");
const imageMaxSideInput = document.querySelector("#imageMaxSide");
const imageQualityInput = document.querySelector("#imageQuality");
const connectionTimeoutInput = document.querySelector("#connectionTimeout");
const analysisTimeoutInput = document.querySelector("#analysisTimeout");
const preferStreamingInput = document.querySelector("#preferStreaming");
const hoverBadgeInput = document.querySelector("#hoverBadge");
const DEFAULT_SAVE_BUTTON_LABEL = t("saveConnection");

let popupInitialized = false;
let setupFlowActive = false;
let saveButtonLabel = DEFAULT_SAVE_BUTTON_LABEL;
let continuationReady = false;
let profiles = [];
let activeProfileId = "";
let suppressDirty = false;

void initPopup();

async function initPopup() {
  const [appState, setupState, localDraft] = await Promise.all([
    chrome.runtime.sendMessage({ type: "RIPT_GET_APP_STATE" }).catch(() => null),
    chrome.runtime.sendMessage({ type: "RIPT_GET_SETUP_STATE" }).catch(() => ({ active: false })),
    chrome.storage.local.get(STORAGE_KEYS.draft)
  ]);

  setupFlowActive = Boolean(setupState?.active);
  saveButtonLabel = DEFAULT_SAVE_BUTTON_LABEL;
  saveButton.textContent = saveButtonLabel;

  profiles = Array.isArray(appState?.profiles) ? appState.profiles : [];
  activeProfileId = appState?.activeProfileId || profiles[0]?.id || "";
  applyOptions(appState?.options || DEFAULT_OPTIONS);

  const draft = localDraft[STORAGE_KEYS.draft];
  const hasDraft = draft && typeof draft === "object";
  const active = profiles.find((item) => item.id === activeProfileId) || profiles[0] || null;

  suppressDirty = true;
  renderProfileOptions();
  if (hasDraft) {
    apiUrlInput.value = String(draft.apiUrl ?? "");
    modelInput.value = String(draft.model ?? "");
    apiKeyInput.value = active?.apiKey || appState?.settings?.[STORAGE_KEYS.apiKey] || "";
    profileNameInput.value = active?.name || t("defaultProfileName");
  } else if (active) {
    fillProfile(active);
  } else {
    fillProfile({
      id: "",
      name: t("defaultProfileName"),
      apiUrl: "",
      apiKey: "",
      model: ""
    });
  }
  suppressDirty = false;
  popupInitialized = true;

  if (hasDraft) {
    setStatus(setupFlowActive ? t("draftRestoredContinue") : t("draftRestored"), "dirty");
    return;
  }

  const hasBinding = Boolean(apiUrlInput.value && apiKeyInput.value && modelInput.value);
  if (setupFlowActive) {
    setStatus(
      hasBinding ? t("validateCurrentConnection") : t("completeConnectionFirst"),
      hasBinding ? "dirty" : "idle"
    );
  } else {
    setStatus(
      hasBinding ? t("connectionSavedPicker") : t("fillConnectionFields"),
      hasBinding ? "success" : "idle"
    );
  }
}

function applyOptions(options) {
  const normalized = normalizeOptions(options);
  imageModeInput.value = normalized.imageMode;
  imageMaxSideInput.value = String(normalized.imageMaxSide);
  imageQualityInput.value = String(normalized.imageQuality);
  connectionTimeoutInput.value = String(Math.round(normalized.connectionTimeoutMs / 1000));
  analysisTimeoutInput.value = String(Math.round(normalized.analysisTimeoutMs / 1000));
  preferStreamingInput.checked = normalized.preferStreaming;
  hoverBadgeInput.checked = normalized.hoverBadge;
}

function readOptionsFromForm() {
  return normalizeOptions({
    imageMode: imageModeInput.value,
    imageMaxSide: Number(imageMaxSideInput.value),
    imageQuality: Number(imageQualityInput.value),
    connectionTimeoutMs: Number(connectionTimeoutInput.value) * 1000,
    analysisTimeoutMs: Number(analysisTimeoutInput.value) * 1000,
    preferStreaming: preferStreamingInput.checked,
    hoverBadge: hoverBadgeInput.checked
  });
}

function renderProfileOptions() {
  profileSelect.innerHTML = "";
  if (!profiles.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = t("defaultProfileName");
    profileSelect.appendChild(option);
    return;
  }
  profiles.forEach((profile) => {
    const option = document.createElement("option");
    option.value = profile.id;
    option.textContent = profile.name || t("defaultProfileName");
    profileSelect.appendChild(option);
  });
  profileSelect.value = activeProfileId || profiles[0]?.id || "";
}

function fillProfile(profile) {
  profileNameInput.value = profile?.name || t("defaultProfileName");
  apiUrlInput.value = profile?.apiUrl || "";
  apiKeyInput.value = profile?.apiKey || "";
  modelInput.value = profile?.model || "";
  setApiKeyVisibility(false);
}

function markDirty() {
  if (!popupInitialized || suppressDirty) return;
  resetContinuationAction();
  saveDraft();
  setConnectionState(t("configurationChanged"), "dirty");
}

[
  apiUrlInput,
  apiKeyInput,
  modelInput,
  profileNameInput,
  imageModeInput,
  imageMaxSideInput,
  imageQualityInput,
  connectionTimeoutInput,
  analysisTimeoutInput,
  preferStreamingInput,
  hoverBadgeInput
].forEach((input) => {
  input.addEventListener("input", markDirty);
  input.addEventListener("change", markDirty);
});

profileSelect.addEventListener("change", async () => {
  syncCurrentProfileFromForm();
  activeProfileId = profileSelect.value;
  const active = profiles.find((item) => item.id === activeProfileId);
  suppressDirty = true;
  if (active) fillProfile(active);
  suppressDirty = false;
  await persistProfiles(false);
  setStatus(t("profileSwitched"), "dirty");
});

document.querySelectorAll("[data-preset]").forEach((button) => {
  button.addEventListener("click", () => {
    const presetId = button.dataset.preset;
    document.querySelectorAll("[data-preset]").forEach((item) => {
      item.classList.toggle("is-active", item === button);
    });
    if (presetId === "custom") {
      apiUrlInput.focus();
      markDirty();
      return;
    }
    const preset = CONNECTION_PRESETS[presetId];
    if (!preset) return;
    apiUrlInput.value = preset.apiUrl;
    modelInput.value = preset.model;
    if (!profileNameInput.value.trim() || profileNameInput.value === t("defaultProfileName")) {
      profileNameInput.value = preset.name === "Local" ? t("presetLocal") : preset.name;
    }
    markDirty();
  });
});

addProfileButton.addEventListener("click", async () => {
  syncCurrentProfileFromForm();
  const profile = {
    id: createProfileId(),
    name: `${t("defaultProfileName")} ${profiles.length + 1}`,
    apiUrl: LOCAL_DEFAULT_API_URL,
    apiKey: "",
    model: LOCAL_DEFAULT_MODEL
  };
  profiles.push(profile);
  activeProfileId = profile.id;
  renderProfileOptions();
  suppressDirty = true;
  fillProfile(profile);
  suppressDirty = false;
  await persistProfiles(false);
  setStatus(t("profileAdded"), "dirty");
});

deleteProfileButton.addEventListener("click", async () => {
  if (!profiles.length) return;
  profiles = profiles.filter((item) => item.id !== activeProfileId);
  activeProfileId = profiles[0]?.id || "";
  renderProfileOptions();
  suppressDirty = true;
  if (profiles[0]) fillProfile(profiles[0]);
  else fillProfile({ name: t("defaultProfileName"), apiUrl: "", apiKey: "", model: "" });
  suppressDirty = false;
  await persistProfiles(false);
  setStatus(t("profileDeleted"), profiles.length ? "dirty" : "idle");
});

refreshModelsButton.addEventListener("click", async () => {
  const apiUrl = apiUrlInput.value.trim();
  const apiKey = normalizeApiKey(apiKeyInput.value);
  if (!apiUrl || !apiKey) {
    setStatus(t("fillConnectionFields"), "error");
    return;
  }
  if (!isValidApiUrl(apiUrl)) {
    setStatus(t("invalidApiUrlFormat"), "error");
    return;
  }

  const hasApiAccess = await requestApiOriginAccess(apiUrl);
  if (!hasApiAccess) {
    setStatus(t("apiPermissionRequired"), "error");
    return;
  }

  refreshModelsButton.disabled = true;
  setStatus(t("fetchingModels"), "pending");
  let response;
  try {
    response = await chrome.runtime.sendMessage({
      type: "RIPT_LIST_MODELS",
      apiUrl,
      apiKey
    });
  } catch (error) {
    refreshModelsButton.disabled = false;
    setStatus(error?.message || t("fetchModelsFailed"), "error");
    return;
  }
  refreshModelsButton.disabled = false;

  if (!response?.ok) {
    setStatus(response?.message || t("fetchModelsFailed"), "error");
    return;
  }

  modelList.innerHTML = "";
  (response.models || []).forEach((model) => {
    const option = document.createElement("option");
    option.value = model;
    modelList.appendChild(option);
  });
  setStatus(
    t("modelsFetched", [String((response.models || []).length)]),
    "success"
  );
});

exportConfigButton.addEventListener("click", async () => {
  syncCurrentProfileFromForm();
  const payload = exportConfigPayload({
    profiles,
    activeProfileId,
    options: readOptionsFromForm()
  });
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `image2prompt-config-${Date.now()}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
  setStatus(t("configExported"), "success");
});

importConfigButton.addEventListener("click", () => importFileInput.click());
importFileInput.addEventListener("change", async () => {
  const file = importFileInput.files?.[0];
  importFileInput.value = "";
  if (!file) return;
  try {
    const text = await file.text();
    const payload = JSON.parse(text);
    const importedProfiles = Array.isArray(payload.profiles) ? payload.profiles : [];
    if (!importedProfiles.length) {
      setStatus(t("configImportInvalid"), "error");
      return;
    }
    profiles = importedProfiles.map((item) => ({
      id: item.id || createProfileId(),
      name: item.name || t("defaultProfileName"),
      apiUrl: String(item.apiUrl || "").trim(),
      apiKey: normalizeApiKey(item.apiKey),
      model: String(item.model || "").trim()
    }));
    activeProfileId = payload.activeProfileId || profiles[0].id;
    applyOptions(payload.options || DEFAULT_OPTIONS);
    renderProfileOptions();
    const active = profiles.find((item) => item.id === activeProfileId) || profiles[0];
    suppressDirty = true;
    fillProfile(active);
    suppressDirty = false;
    await persistProfiles(true);
    setStatus(t("configImported"), "success");
  } catch {
    setStatus(t("configImportInvalid"), "error");
  }
});

toggleKeyButton.addEventListener("click", () => {
  const shouldShow = apiKeyInput.type === "password";
  setApiKeyVisibility(shouldShow);
});

connectionForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (continuationReady) {
    await continueSetupFlowFromPage();
    return;
  }

  const apiUrl = apiUrlInput.value.trim();
  const apiKey = normalizeApiKey(apiKeyInput.value);
  const model = modelInput.value.trim();
  const profileName = profileNameInput.value.trim() || t("defaultProfileName");

  if (!apiUrl || !apiKey || !model) {
    setStatus(t("connectionFieldsRequired"), "error");
    return;
  }

  if (!isValidApiUrl(apiUrl)) {
    setStatus(t("invalidApiUrlFormat"), "error");
    return;
  }

  apiKeyInput.value = apiKey;

  const hasApiAccess = await requestApiOriginAccess(apiUrl);
  if (!hasApiAccess) {
    setStatus(t("apiPermissionRequired"), "error");
    return;
  }

  setSaveButtonLoading(true);
  setStatus(t("checkingConnectionWait"), "pending");

  let response;
  try {
    response = await chrome.runtime.sendMessage({
      type: "RIPT_TEST_SAVE_BINDING",
      apiUrl,
      apiKey,
      model,
      profileId: activeProfileId,
      profileName,
      options: readOptionsFromForm()
    });
  } catch (error) {
    setSaveButtonLoading(false);
    setStatus(error?.message || t("connectionTestFailed"), "error");
    return;
  }

  setSaveButtonLoading(false);

  if (!response?.ok) {
    setStatus(response?.message || t("connectionTestFailed"), "error");
    return;
  }

  profiles = Array.isArray(response.profiles) ? response.profiles : profiles;
  activeProfileId = response.activeProfileId || activeProfileId;
  renderProfileOptions();
  const active = profiles.find((item) => item.id === activeProfileId);
  if (active) {
    suppressDirty = true;
    fillProfile(active);
    suppressDirty = false;
  }

  await chrome.storage.local.remove(STORAGE_KEYS.draft);
  setApiKeyVisibility(false);
  if (response.continuationPending) {
    continuationReady = true;
    saveButtonLabel = t("returnAndContinue");
    saveButton.textContent = saveButtonLabel;
    setStatus(t("savedClickToReturn", [response.message]), "success");
    return;
  }
  setStatus(response.message || t("connectionSaved"), "success");
});

clearButton.addEventListener("click", async () => {
  resetContinuationAction();
  await Promise.all([
    chrome.storage.local.remove([
      ...BINDING_STORAGE_KEYS,
      STORAGE_KEYS.draft,
      STORAGE_KEYS.profiles,
      STORAGE_KEYS.activeProfileId,
      STORAGE_KEYS.options
    ]),
    chrome.storage.sync.remove(BINDING_STORAGE_KEYS)
  ]);
  profiles = [];
  activeProfileId = "";
  renderProfileOptions();
  suppressDirty = true;
  fillProfile({
    name: t("defaultProfileName"),
    apiUrl: "",
    apiKey: "",
    model: ""
  });
  applyOptions(DEFAULT_OPTIONS);
  suppressDirty = false;
  setStatus(t("configurationCleared"), "idle");
});

async function continueSetupFlowFromPage() {
  setSaveButtonLoading(true, t("returningShort"));
  setStatus(t("returningToSource"), "pending");

  let response;
  try {
    response = await chrome.runtime.sendMessage({ type: "RIPT_CONTINUE_SETUP_FLOW" });
  } catch (error) {
    setSaveButtonLoading(false);
    setStatus(error?.message || t("returnFailed"), "error");
    return;
  }

  setSaveButtonLoading(false);
  if (!response?.ok || !response.resumed) {
    resetContinuationAction();
    setStatus(response?.message || t("sourcePageClosed"), response?.ok ? "success" : "error");
    return;
  }

  if (response.closeSettings) {
    const currentTab = await chrome.tabs.getCurrent().catch(() => null);
    if (currentTab?.id) {
      await chrome.tabs.remove(currentTab.id).catch(() => null);
    }
  }
}

function resetContinuationAction() {
  if (!continuationReady) return;
  continuationReady = false;
  saveButtonLabel = DEFAULT_SAVE_BUTTON_LABEL;
  saveButton.disabled = false;
  saveButton.classList.remove("is-loading");
  saveButton.textContent = saveButtonLabel;
}

function syncCurrentProfileFromForm() {
  if (!activeProfileId) return;
  const index = profiles.findIndex((item) => item.id === activeProfileId);
  if (index < 0) return;
  profiles[index] = {
    ...profiles[index],
    name: profileNameInput.value.trim() || t("defaultProfileName"),
    apiUrl: apiUrlInput.value.trim(),
    apiKey: normalizeApiKey(apiKeyInput.value),
    model: modelInput.value.trim()
  };
}

async function persistProfiles(includeOptions) {
  syncCurrentProfileFromForm();
  await chrome.runtime.sendMessage({
    type: "RIPT_SAVE_PROFILES",
    profiles,
    activeProfileId,
    options: includeOptions ? readOptionsFromForm() : readOptionsFromForm()
  }).catch(() => null);
}

function saveDraft() {
  if (!popupInitialized) return;
  void chrome.storage.local.set({
    [STORAGE_KEYS.draft]: {
      apiUrl: apiUrlInput.value,
      model: modelInput.value,
      updatedAt: Date.now()
    }
  });
}

function setSaveButtonLoading(isLoading, loadingLabel = t("checkingShort")) {
  saveButton.disabled = isLoading;
  saveButton.classList.toggle("is-loading", isLoading);
  saveButton.textContent = isLoading ? loadingLabel : saveButtonLabel;
}

function setApiKeyVisibility(isVisible) {
  apiKeyInput.type = isVisible ? "text" : "password";
  toggleKeyButton.textContent = isVisible ? t("hide") : t("show");
  toggleKeyButton.setAttribute("aria-label", isVisible ? t("hideApiKey") : t("showApiKey"));
}

function setStatus(message, state = "success") {
  statusEl.textContent = message;
  statusEl.dataset.state = state;

  const labels = {
    success: t("visionModelConnected"),
    error: t("connectionNeedsAttention"),
    pending: t("checkingConnection"),
    dirty: t("configurationUnsaved"),
    idle: t("visionModelDisconnected")
  };
  setConnectionState(labels[state] || labels.idle, state);
}

function setConnectionState(message, state) {
  connectionStateEl.textContent = message;
  connectionStateEl.dataset.state = state;

  const completionStates = {
    success: [t("configurationReady"), t("clickIconToSelect")],
    error: [t("connectionAlmostReady"), t("checkAndTestAgain")],
    pending: [t("checkingConnection"), t("almostThere")],
    dirty: [t("configurationIncomplete"), t("testAndSaveToStart")],
    idle: [t("connectToStart"), t("fillAndTestConfiguration")]
  };
  const setupCompletionStates = {
    success: [t("connectionVerified"), t("savedConfirmReturn")],
    error: [t("connectionAlmostReady"), t("checkAndTestAgain")],
    pending: [t("processing"), t("pleaseWait")],
    dirty: [t("configurationIncomplete"), t("testToContinue")],
    idle: [t("connectToContinue"), t("fillAndTestConfiguration")]
  };
  const states = setupFlowActive ? setupCompletionStates : completionStates;
  const [title, hint] = states[state] || states.idle;
  completionNoteEl.dataset.state = state;
  completionTitleEl.textContent = title;
  completionHintEl.textContent = hint;
}
