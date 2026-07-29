(function initReverseImagePromptContent() {
  // Extension reload leaves the old content script alive but invalid.
  // Dispose previous instance, then bind this script to the current runtime id.
  try {
    window.__riptDispose?.();
  } catch {
    // ignore dispose errors from invalidated contexts
  }

  let disposed = false;
  const runtimeId = chrome.runtime?.id;
  if (!runtimeId) return;

  window.__riptDispose = disposeExtensionContent;
  window.__riptContentLoaded = runtimeId;

  function isExtensionAlive() {
    try {
      return !disposed && Boolean(chrome.runtime?.id);
    } catch {
      return false;
    }
  }

  function disposeExtensionContent() {
    if (disposed) return;
    disposed = true;
    try {
      stopVisualProgress();
      stopRewriteProgress();
      if (pickerActive) {
        pickerActive = false;
        document.removeEventListener("pointermove", handlePickerMove, true);
        document.removeEventListener("click", handlePickerClick, true);
        document.removeEventListener("keydown", handlePickerKeydown, true);
        window.removeEventListener("scroll", refreshPickerOutline, true);
        window.removeEventListener("resize", refreshPickerOutline, true);
        document.documentElement.style.removeProperty("cursor");
      }
      document.removeEventListener("contextmenu", handleContextMenuCapture, true);
      document.removeEventListener("pointerover", handleHoverPointerOver, true);
      document.removeEventListener("pointerout", handleHoverPointerOut, true);
      window.removeEventListener("scroll", refreshHoverBadgePosition, true);
      window.removeEventListener("resize", refreshHoverBadgePosition, true);
      window.removeEventListener("pagehide", resetExtensionUi);
      window.removeEventListener("pageshow", handlePageShow);
      window.removeEventListener("popstate", resetExtensionUi);
      host?.remove();
    } catch {
      // ignore
    }
    host = null;
    shadow = null;
    hoverBadgeEl = null;
    if (window.__riptContentLoaded === runtimeId) {
      delete window.__riptContentLoaded;
    }
    if (window.__riptDispose === disposeExtensionContent) {
      delete window.__riptDispose;
    }
  }

  function t(key, substitutions = []) {
    let message = key;
    try {
      if (isExtensionAlive()) {
        message = chrome.i18n.getMessage(key) || key;
      }
    } catch {
      message = key;
    }
    const values = Array.isArray(substitutions) ? substitutions : [substitutions];
    return message.replace(/\{(\d+)\}/g, (match, index) => (
      values[Number(index)] === undefined ? match : String(values[Number(index)])
    ));
  }

  function extensionUrl(path) {
    try {
      if (!isExtensionAlive()) return "";
      return chrome.runtime.getURL(path);
    } catch {
      return "";
    }
  }

  function safeSendMessage(payload) {
    if (!isExtensionAlive()) {
      disposeExtensionContent();
      return Promise.reject(new Error("Extension context invalidated."));
    }
    try {
      return chrome.runtime.sendMessage(payload);
    } catch (error) {
      disposeExtensionContent();
      return Promise.reject(error);
    }
  }

  let host = null;
  let shadow = null;
  let lastPoint = { x: 120, y: 120 };
  let lastImageRect = null;
  let visualProgress = 0;
  let progressTimer = null;
  let rewriteProgressTimer = null;
  let progressStartTime = 0;
  let dragState = null;
  let pickerActive = false;
  let pickerTarget = null;
  let lockedPickerTarget = null;
  let hoverBadgeEnabled = true;
  let hoverCandidate = null;
  let hoverHideTimer = null;
  let hoverBadgeEl = null;
  let analysisWatchdogTimer = null;
  let analysisInFlight = false;
  let analysisWatchdogToken = 0;
  let activeRequestId = null;

  function handleContextMenuCapture(event) {
    if (!isExtensionAlive()) {
      disposeExtensionContent();
      return;
    }
    if (event.target instanceof HTMLImageElement) {
      const rect = event.target.getBoundingClientRect();
      lastPoint = clampPoint({
        x: event.clientX,
        y: event.clientY
      });
      lastImageRect = {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height
      };
    }
  }

  document.addEventListener("contextmenu", handleContextMenuCapture, true);

  void initHoverBadge();
  function handlePageShow(event) {
    if (event.persisted) resetExtensionUi();
  }
  window.addEventListener("pagehide", resetExtensionUi);
  window.addEventListener("pageshow", handlePageShow);
  window.addEventListener("popstate", resetExtensionUi);

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (!isExtensionAlive()) {
        disposeExtensionContent();
        return;
      }
      if (area !== "local") return;

      if (changes.ript_options) {
        const next = changes.ript_options.newValue;
        hoverBadgeEnabled = !(next && next.hoverBadge === false);
        if (!hoverBadgeEnabled) hideHoverBadge();
      }

      if (!activeRequestId) return;
      const jobKey = `ript_job_${activeRequestId}`;
      const jobChange = changes[jobKey];
      if (!jobChange?.newValue) return;
      applyBackgroundEvent(jobChange.newValue);
    });
  } catch {
    disposeExtensionContent();
    return;
  }

  try {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!isExtensionAlive()) {
        disposeExtensionContent();
        return false;
      }
      if (message?.type === "RIPT_PING") {
        sendResponse({ ok: true });
        return false;
      }

      if (message?.type === "RIPT_GET_LAST_CONTEXT_POINT") {
        sendResponse({
          point: getPreferredPanelPoint(),
          imageRect: lastImageRect,
          viewport: {
            width: window.innerWidth,
            height: window.innerHeight
          }
        });
        return false;
      }

      if (message?.type === "RIPT_SET_CAPTURE_VISIBILITY") {
        if (host) {
          host.style.visibility = message.hidden ? "hidden" : "visible";
        }
        sendResponse({ ok: true });
        return false;
      }

      if (message?.type === "RIPT_TOGGLE_PICKER") {
        togglePickerMode();
        sendResponse({ ok: true, active: pickerActive });
        return false;
      }

      if (message?.type === "RIPT_RESET_UI") {
        resetExtensionUi();
        sendResponse({ ok: true });
        return false;
      }

      if (message?.point) {
        lastPoint = clampPoint(message.point);
      }

      if (message?.requestId && activeRequestId && message.requestId !== activeRequestId) {
        return false;
      }

      applyBackgroundEvent(message);
      return false;
    });
  } catch {
    disposeExtensionContent();
    return;
  }

  function applyBackgroundEvent(message) {
    if (!message?.type || !isExtensionAlive()) return;
    if (message.requestId && activeRequestId && message.requestId !== activeRequestId) return;

    if (message.type === "RIPT_SHOW_LOADING" || message.type === "RIPT_SHOW_PROGRESS") {
      showProgress({
        point: message.point ? clampPoint(message.point) : lastPoint,
        percent: message.percent || 12,
        label: message.label || t("progressDefault"),
        force: Boolean(message.force)
      });
      return;
    }

    if (message.type === "RIPT_SHOW_STREAM") {
      showStream(message.text || "", message.point ? clampPoint(message.point) : lastPoint, message.srcUrl || "");
      return;
    }

    if (message.type === "RIPT_SHOW_RESULT") {
      showResult(message.result, message.point ? clampPoint(message.point) : lastPoint, message.srcUrl || "");
      return;
    }

    if (message.type === "RIPT_SHOW_ERROR") {
      showError(message.message || t("processingFailed"), message.point ? clampPoint(message.point) : lastPoint);
    }
  }

  async function initHoverBadge() {
    if (!isExtensionAlive()) return;
    try {
      const stored = await chrome.storage.local.get("ript_options");
      hoverBadgeEnabled = !(stored?.ript_options && stored.ript_options.hoverBadge === false);
    } catch {
      if (!isExtensionAlive()) {
        disposeExtensionContent();
        return;
      }
      hoverBadgeEnabled = true;
    }

    document.addEventListener("pointerover", handleHoverPointerOver, true);
    document.addEventListener("pointerout", handleHoverPointerOut, true);
    window.addEventListener("scroll", refreshHoverBadgePosition, true);
    window.addEventListener("resize", refreshHoverBadgePosition, true);
  }

  function handleHoverPointerOver(event) {
    if (!isExtensionAlive()) {
      disposeExtensionContent();
      return;
    }
    if (!hoverBadgeEnabled || pickerActive) return;
    if (!(event.target instanceof Element)) return;
    if (host && (event.target === host || host.contains(event.target))) return;

    const candidate = findHoverImageCandidate(event.target);
    if (!candidate) return;

    clearTimeout(hoverHideTimer);
    hoverHideTimer = null;
    showHoverBadge(candidate);
  }

  function handleHoverPointerOut(event) {
    if (!hoverBadgeEnabled || pickerActive || !hoverCandidate) return;
    const next = event.relatedTarget;
    if (next instanceof Node) {
      if (hoverCandidate.element?.contains(next)) return;
      if (host && (next === host || host.contains(next))) return;
      if (hoverBadgeEl && (next === hoverBadgeEl || hoverBadgeEl.contains(next))) return;
    }
    scheduleHideHoverBadge();
  }

  function findHoverImageCandidate(target) {
    const candidate = getPickerCandidate(target, false)
      || getPickerCandidate(target, true);
    if (!candidate?.element || !candidate.srcUrl) return null;

    const rect = candidate.element.getBoundingClientRect();
    if (!isUsableHoverRect(rect)) return null;
    return candidate;
  }

  function isUsableHoverRect(rect) {
    return Boolean(
      rect
      && rect.width >= 72
      && rect.height >= 72
      && rect.bottom > 8
      && rect.right > 8
      && rect.top < window.innerHeight - 8
      && rect.left < window.innerWidth - 8
    );
  }

  function ensureHoverBadge() {
    const root = ensureShadow();
    if (hoverBadgeEl?.isConnected) return hoverBadgeEl;

    hoverBadgeEl = document.createElement("button");
    hoverBadgeEl.type = "button";
    hoverBadgeEl.className = "ript-hover-badge";
    hoverBadgeEl.hidden = true;
    hoverBadgeEl.setAttribute("aria-label", t("hoverBadgeAria"));
    hoverBadgeEl.title = t("hoverBadgeTitle");
    hoverBadgeEl.innerHTML = `
      <img src="${extensionUrl("icons/icon48.png")}" alt="">
      <span>I2P</span>
    `;
    hoverBadgeEl.addEventListener("pointerenter", () => {
      clearTimeout(hoverHideTimer);
      hoverHideTimer = null;
    });
    hoverBadgeEl.addEventListener("pointerleave", scheduleHideHoverBadge);
    hoverBadgeEl.addEventListener("click", handleHoverBadgeClick);
    root.appendChild(hoverBadgeEl);
    return hoverBadgeEl;
  }

  function showHoverBadge(candidate) {
    hoverCandidate = candidate;
    const badge = ensureHoverBadge();
    badge.hidden = false;
    refreshHoverBadgePosition();
  }

  function refreshHoverBadgePosition() {
    if (!hoverBadgeEl || hoverBadgeEl.hidden || !hoverCandidate?.element?.isConnected) {
      hideHoverBadge();
      return;
    }

    const rect = hoverCandidate.element.getBoundingClientRect();
    if (!isUsableHoverRect(rect)) {
      hideHoverBadge();
      return;
    }

    const left = Math.max(8, Math.round(rect.left + 8));
    const top = Math.max(8, Math.round(rect.top + 8));
    hoverBadgeEl.style.transform = `translate3d(${left}px, ${top}px, 0)`;
  }

  function scheduleHideHoverBadge() {
    clearTimeout(hoverHideTimer);
    hoverHideTimer = window.setTimeout(() => {
      hideHoverBadge();
    }, 160);
  }

  function hideHoverBadge() {
    clearTimeout(hoverHideTimer);
    hoverHideTimer = null;
    hoverCandidate = null;
    if (hoverBadgeEl) hoverBadgeEl.hidden = true;
  }

  function handleHoverBadgeClick(event) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation();

    const candidate = hoverCandidate;
    if (!candidate?.srcUrl || !candidate.element?.isConnected) return;

    const rect = candidate.element.getBoundingClientRect();
    const point = clampPoint({
      x: rect.left + Math.min(rect.width / 2, 120),
      y: rect.top + Math.min(rect.height / 2, 120)
    });

    lastPoint = point;
    lastImageRect = {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height
    };

    hideHoverBadge();
    resetExtensionUi();
    activeRequestId = `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    showProgress({ point, percent: 4, label: t("imageSelectedPreparing"), force: true });

    void safeSendMessage({
      type: "RIPT_ANALYZE_SELECTED_IMAGE",
      requestId: activeRequestId,
      srcUrl: candidate.srcUrl,
      point,
      imageRect: lastImageRect,
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight
      }
    }).then((response) => {
      if (response && response.ok === false) {
        showError(response.message || t("contentScriptConnectionLost"), point);
      }
    }).catch(() => {
      showError(t("contentScriptConnectionLost"), point);
    });
  }

  function resetExtensionUi() {
    analysisInFlight = false;
    activeRequestId = null;
    clearAnalysisWatchdog();
    stopVisualProgress();
    stopRewriteProgress();
    stopPickerMode();
    hideHoverBadge();
    shadow?.querySelectorAll(".ript-panel").forEach((panel) => panel.remove());
  }

  function clearAnalysisWatchdog() {
    analysisWatchdogToken += 1;
    if (analysisWatchdogTimer) {
      window.clearTimeout(analysisWatchdogTimer);
      analysisWatchdogTimer = null;
    }
  }

  function armAnalysisWatchdog(point) {
    analysisInFlight = true;
    clearAnalysisWatchdog();
    const token = analysisWatchdogToken;
    void (async () => {
      let timeoutMs = 165000;
      try {
        const stored = await chrome.storage.local.get("ript_options");
        const configured = Number(stored?.ript_options?.analysisTimeoutMs);
        if (Number.isFinite(configured) && configured >= 15000) {
          timeoutMs = Math.min(configured + 45000, 660000);
        }
      } catch {
        // keep default
      }
      if (!analysisInFlight || !isExtensionAlive() || token !== analysisWatchdogToken) return;
      analysisWatchdogTimer = window.setTimeout(() => {
        if (!analysisInFlight || !isExtensionAlive() || token !== analysisWatchdogToken) return;
        showError(t("analysisTimeoutDetailed", [Math.round(timeoutMs / 1000)]), point || lastPoint);
      }, timeoutMs);
    })();
  }

  function ensureShadow() {
    if (host && shadow) return shadow;

    host = document.createElement("div");
    host.id = "ript-shadow-host";
    host.style.all = "initial";
    host.style.position = "fixed";
    host.style.left = "0";
    host.style.top = "0";
    host.style.width = "0";
    host.style.height = "0";
    host.style.zIndex = "2147483647";
    (document.body || document.documentElement).appendChild(host);

    shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = getShadowStyles();
    shadow.appendChild(style);

    return shadow;
  }

  function togglePickerMode() {
    if (pickerActive) {
      stopPickerMode();
      return;
    }

    pickerActive = true;
    pickerTarget = null;
    lockedPickerTarget = null;
    hideHoverBadge();
    const root = ensureShadow();
    root.querySelector(".ript-picker-ui")?.remove();

    const picker = document.createElement("div");
    picker.className = "ript-picker-ui";
    picker.innerHTML = `
      <div class="ript-picker-bar" role="status">
        <img class="ript-picker-brand" src="${extensionUrl("brand/logo.svg")}" alt="">
        <div>
          <strong>${escapeHtml(t("pickerTitle"))}</strong>
          <small>${escapeHtml(t("pickerSubtitle"))}</small>
        </div>
        <kbd>Esc</kbd>
        <button type="button" data-ript-picker-settings>${escapeHtml(t("settings"))}</button>
        <button type="button" data-ript-picker-close aria-label="${escapeHtml(t("exitPickerAria"))}">×</button>
      </div>
      <div class="ript-picker-outline" hidden>
        <div class="ript-picker-confirm" data-ript-picker-confirm hidden>
          <span data-ript-picker-meta>${escapeHtml(t("selected"))}</span>
          <button type="button" data-ript-picker-analyze>${escapeHtml(t("analyzeThisImage"))}</button>
          <button type="button" data-ript-picker-reselect>${escapeHtml(t("reselect"))}</button>
        </div>
      </div>
    `;
    root.appendChild(picker);

    picker.querySelector("[data-ript-picker-close]")?.addEventListener("click", stopPickerMode);
    picker.querySelector("[data-ript-picker-settings]")?.addEventListener("click", () => {
      void safeSendMessage({ type: "RIPT_OPEN_SETTINGS" });
      stopPickerMode();
    });
    picker.querySelector("[data-ript-picker-analyze]")?.addEventListener("click", analyzePickerSelection);
    picker.querySelector("[data-ript-picker-reselect]")?.addEventListener("click", resetPickerSelection);

    document.addEventListener("pointermove", handlePickerMove, true);
    document.addEventListener("click", handlePickerClick, true);
    document.addEventListener("keydown", handlePickerKeydown, true);
    window.addEventListener("scroll", refreshPickerOutline, true);
    window.addEventListener("resize", refreshPickerOutline, true);
    document.documentElement.style.cursor = "crosshair";
  }

  function stopPickerMode() {
    if (!pickerActive) return;
    pickerActive = false;
    pickerTarget = null;
    lockedPickerTarget = null;
    document.removeEventListener("pointermove", handlePickerMove, true);
    document.removeEventListener("click", handlePickerClick, true);
    document.removeEventListener("keydown", handlePickerKeydown, true);
    window.removeEventListener("scroll", refreshPickerOutline, true);
    window.removeEventListener("resize", refreshPickerOutline, true);
    document.documentElement.style.removeProperty("cursor");
    shadow?.querySelector(".ript-picker-ui")?.remove();
  }

  function handlePickerMove(event) {
    if (lockedPickerTarget) return;
    const stack = document.elementsFromPoint(event.clientX, event.clientY)
      .filter((element) => element !== host);
    pickerTarget = stack
      .map((element) => getPickerCandidate(element, false))
      .find(Boolean)
      || stack.map((element) => getPickerCandidate(element, true)).find(Boolean)
      || null;
    refreshPickerOutline();
  }

  function refreshPickerOutline() {
    const outline = shadow?.querySelector(".ript-picker-outline");
    if (!outline) return;

    const candidate = lockedPickerTarget || pickerTarget;
    if (!candidate || !candidate.element?.isConnected) {
      outline.hidden = true;
      return;
    }

    const rect = candidate.element.getBoundingClientRect();
    if (!isUsablePickerRect(rect)) {
      outline.hidden = true;
      return;
    }

    outline.hidden = false;
    outline.classList.toggle("is-locked", Boolean(lockedPickerTarget));
    outline.classList.toggle("is-above", rect.bottom + 62 > window.innerHeight);
    outline.style.transform = `translate3d(${Math.round(rect.left)}px, ${Math.round(rect.top)}px, 0)`;
    outline.style.width = `${Math.round(rect.width)}px`;
    outline.style.height = `${Math.round(rect.height)}px`;

    const confirm = outline.querySelector("[data-ript-picker-confirm]");
    const meta = outline.querySelector("[data-ript-picker-meta]");
    if (confirm) confirm.hidden = !lockedPickerTarget;
    if (meta && lockedPickerTarget) {
      const dimensions = getPickerDimensions(lockedPickerTarget, rect);
      meta.textContent = t("selectedDimensions", [dimensions.width, dimensions.height]);
    }
  }

  function handlePickerClick(event) {
    if (event.composedPath().includes(host)) return;
    if (!pickerTarget || lockedPickerTarget) return;

    event.preventDefault();
    event.stopImmediatePropagation();
    lockedPickerTarget = pickerTarget;
    lastPoint = clampPoint({ x: event.clientX, y: event.clientY });
    refreshPickerOutline();
  }

  function analyzePickerSelection() {
    if (!lockedPickerTarget?.srcUrl) return;

    const srcUrl = lockedPickerTarget.srcUrl;
    const rect = lockedPickerTarget.element.getBoundingClientRect();
    const point = clampPoint({
      x: rect.left + rect.width / 2,
      y: rect.top + Math.min(rect.height / 2, 180)
    });
    stopPickerMode();
    activeRequestId = `r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    showProgress({ point, percent: 4, label: t("imageSelectedPreparing"), force: true });

    void safeSendMessage({
      type: "RIPT_ANALYZE_SELECTED_IMAGE",
      requestId: activeRequestId,
      srcUrl,
      point,
      imageRect: {
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height
      },
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight
      }
    }).then((response) => {
      if (response && response.ok === false) {
        showError(response.message || t("contentScriptConnectionLost"), point);
      }
    }).catch(() => {
      showError(t("contentScriptConnectionLost"), point);
    });
  }

  function resetPickerSelection() {
    lockedPickerTarget = null;
    pickerTarget = null;
    refreshPickerOutline();
  }

  function handlePickerKeydown(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      if (lockedPickerTarget) {
        resetPickerSelection();
      } else {
        stopPickerMode();
      }
    }
    if (event.key === "Enter" && lockedPickerTarget) {
      event.preventDefault();
      analyzePickerSelection();
    }
  }

  function getPickerCandidate(target, allowBackground = true) {
    if (!(target instanceof Element) || target === host) return null;

    const directImage = target.closest("img");
    if (directImage instanceof HTMLImageElement) {
      return createPickerCandidate(directImage, directImage.currentSrc || directImage.src, "image");
    }

    const picture = target.closest("picture");
    const pictureImage = picture?.querySelector("img");
    if (pictureImage instanceof HTMLImageElement) {
      return createPickerCandidate(pictureImage, pictureImage.currentSrc || pictureImage.src, "picture");
    }

    if (target instanceof HTMLCanvasElement) {
      try {
        return createPickerCandidate(target, target.toDataURL("image/png"), "canvas");
      } catch {
        return null;
      }
    }

    if (target instanceof HTMLVideoElement && target.poster) {
      return createPickerCandidate(target, new URL(target.poster, location.href).href, "poster");
    }

    if (target.localName === "image") {
      const href = target.getAttribute("href") || target.getAttribute("xlink:href");
      if (href) return createPickerCandidate(target, new URL(href, location.href).href, "svg-image");
    }

    if (!allowBackground) return null;

    let current = target;
    for (let depth = 0; current && depth < 4; depth += 1, current = current.parentElement) {
      if (current === document.body || current === document.documentElement) break;
      const background = getComputedStyle(current).backgroundImage;
      const match = background?.match(/url\(["']?(.+?)["']?\)/i);
      if (!match?.[1]) continue;
      const candidate = createPickerCandidate(current, new URL(match[1], location.href).href, "background");
      if (candidate) return candidate;
    }

    return null;
  }

  function createPickerCandidate(element, srcUrl, kind) {
    if (!element || !srcUrl) return null;
    const rect = element.getBoundingClientRect();
    if (!isUsablePickerRect(rect)) return null;
    return { element, srcUrl, kind };
  }

  function isUsablePickerRect(rect) {
    return rect.width >= 48
      && rect.height >= 48
      && rect.bottom > 0
      && rect.right > 0
      && rect.top < window.innerHeight
      && rect.left < window.innerWidth;
  }

  function getPickerDimensions(candidate, rect) {
    if (candidate.element instanceof HTMLImageElement) {
      return {
        width: candidate.element.naturalWidth || Math.round(rect.width),
        height: candidate.element.naturalHeight || Math.round(rect.height)
      };
    }
    if (candidate.element instanceof HTMLCanvasElement) {
      return { width: candidate.element.width, height: candidate.element.height };
    }
    if (candidate.element instanceof HTMLVideoElement) {
      return {
        width: candidate.element.videoWidth || Math.round(rect.width),
        height: candidate.element.videoHeight || Math.round(rect.height)
      };
    }
    return { width: Math.round(rect.width), height: Math.round(rect.height) };
  }

  function showProgress({ point, percent, label, force = false }) {
    const root = ensureShadow();
    let panel = root.querySelector(".ript-panel");
    const hasProgress = Boolean(root.querySelector(".ript-progress-fill"));

    if (force || !panel || !hasProgress) {
      visualProgress = 0;
      root.querySelector(".ript-panel")?.remove();
      panel = createShell(point, `
        <section class="ript-card ript-card--loading">
          <div class="ript-head ript-drag-handle">
            <div class="ript-title-row">
              <h2>${escapeHtml(t("analyzingImage"))}</h2>
              <span data-ript-progress-number>0%</span>
            </div>
            <button class="ript-close" type="button" aria-label="${escapeHtml(t("close"))}">×</button>
          </div>
          <div class="ript-progress-track" aria-label="${escapeHtml(t("progressAria"))}">
            <span class="ript-progress-fill" style="width: 0%"></span>
          </div>
          <p class="ript-progress-label" data-ript-progress-label>${escapeHtml(label)}</p>
        </section>
      `);
      root.appendChild(panel);
      startVisualProgress(root);
      armAnalysisWatchdog(point);
    }

    updateProgressLabel(root, label);
    if (percent >= 90) {
      visualProgress = Math.max(visualProgress, 90);
      renderProgress(root, visualProgress);
    }
    bindClose(root);
    bindDrag(root);
  }

  function showError(message, point) {
    const root = ensureShadow();
    analysisInFlight = false;
    activeRequestId = null;
    clearAnalysisWatchdog();
    stopVisualProgress();
    root.querySelector(".ript-panel")?.remove();
    root.appendChild(createShell(point, `
      <section class="ript-card ript-card--compact">
        <div class="ript-head ript-drag-handle">
          <div class="ript-heading-lockup"><span class="ript-mark ript-mark--error" aria-hidden="true">×</span><h2>${escapeHtml(t("incompleteTitle"))}</h2></div>
          <div class="ript-head-actions">
            <button class="ript-settings" type="button" data-ript-settings>${escapeHtml(t("checkSettings"))}</button>
            <button class="ript-close" type="button" aria-label="${escapeHtml(t("close"))}">×</button>
          </div>
        </div>
        <p class="ript-error">${escapeHtml(message)}</p>
      </section>
    `));
    bindClose(root);
    bindSettings(root);
    bindDrag(root);
  }

  function showStream(text, point, sourceUrl) {
    const root = ensureShadow();
    stopVisualProgress();
    const existing = root.querySelector("[data-ript-stream-text]");
    if (existing) {
      existing.value = text;
      existing.scrollTop = existing.scrollHeight;
      updateSourceMeta(root, sourceUrl);
      return;
    }

    root.querySelector(".ript-panel")?.remove();
    const panel = createShell(point, `
      <article class="ript-card ript-result-card">
        <div class="ript-head ript-drag-handle">
          <header class="ript-result-header">
            <h2>${escapeHtml(t("workspaceTitle"))}</h2>
            <p>${escapeHtml(t("streamingPartial"))}</p>
          </header>
          <div class="ript-head-actions">
            <button class="ript-settings" type="button" data-ript-settings>${escapeHtml(t("settings"))}</button>
            <button class="ript-close" type="button" aria-label="${escapeHtml(t("close"))}">×</button>
          </div>
        </div>
        <div class="ript-result-source">
          <span>${escapeHtml(t("currentImage"))}</span>
          <strong data-ript-source-meta>${escapeHtml(t("webImage"))}</strong>
        </div>
        <label class="ript-prompt-box">
          <span>${escapeHtml(t("promptLabel"))}</span>
          <textarea data-ript-stream-text readonly>${escapeHtml(text)}</textarea>
        </label>
      </article>
    `);
    root.appendChild(panel);
    bindClose(root);
    bindSettings(root);
    bindDrag(root);
    updateSourceMeta(root, sourceUrl);
  }

  function showResult(result, point, sourceUrl) {
    const root = ensureShadow();
    analysisInFlight = false;
    activeRequestId = null;
    clearAnalysisWatchdog();
    root.querySelector(".ript-panel")?.remove();

    const originalPrompt = formatJsonText(result?.json || "{}");

    const panel = createShell(point, `
      <article class="ript-card ript-result-card">
        <div class="ript-head ript-drag-handle">
          <header class="ript-result-header">
            <h2>${escapeHtml(t("workspaceTitle"))}</h2>
            <p><span aria-hidden="true">✓</span> ${escapeHtml(t("analysisComplete"))}</p>
          </header>
          <div class="ript-head-actions">
            <button class="ript-settings" type="button" data-ript-settings>${escapeHtml(t("settings"))}</button>
            <button class="ript-close" type="button" aria-label="${escapeHtml(t("close"))}">×</button>
          </div>
        </div>
        <div class="ript-result-source">
          ${sourceUrl ? `<img src="${escapeHtml(sourceUrl)}" alt="${escapeHtml(t("currentImageAlt"))}">` : ""}
          <div><strong>${escapeHtml(t("currentImage"))}</strong><span data-ript-source-meta>${escapeHtml(t("readingDimensions"))}</span></div>
        </div>
        <section class="ript-result-editor" aria-labelledby="riptPromptLabel">
          <h3 id="riptPromptLabel">${escapeHtml(t("promptLabel"))}</h3>
          <div class="ript-version-bar">
            <span>${escapeHtml(t("currentVersion"))}<strong data-ript-version-label>${escapeHtml(t("originalPrompt"))}</strong></span>
            <button type="button" data-ript-restore hidden>${escapeHtml(t("restoreOriginal"))}</button>
          </div>
          <textarea class="ript-result-text" data-ript-active-text spellcheck="false">${escapeHtml(originalPrompt)}</textarea>
        </section>
        <section class="ript-rewrite-section" aria-labelledby="riptRewriteLabel">
          <h3 id="riptRewriteLabel">${escapeHtml(t("adjustPrompt"))}</h3>
          <div class="ript-rewrite">
            <input data-ript-rewrite-input type="text" placeholder="${escapeHtml(t("rewritePlaceholder"))}">
            <button class="ript-secondary" type="button" data-ript-rewrite>${escapeHtml(t("applyChanges"))}</button>
          </div>
          <div class="ript-rewrite-progress" data-ript-rewrite-progress hidden>
            <span class="ript-rewrite-progress-fill" data-ript-rewrite-progress-fill style="width: 0%"></span>
          </div>
          <p class="ript-rewrite-status" data-ript-rewrite-status></p>
        </section>
        <footer class="ript-result-footer">
          <div class="ript-destination-heading">
            <strong>${escapeHtml(t("continueCreating"))}</strong>
            <span>${escapeHtml(t("openInAITools"))}</span>
          </div>
          <div class="ript-destination-actions">
            <button type="button" data-ript-destination="chatgpt" aria-label="${escapeHtml(t("openInChatGPTAria"))}">
              <span class="ript-destination-icon ript-destination-icon--chatgpt" aria-hidden="true">
                <img src="${extensionUrl("assets/brands/chatgpt.png")}" alt="">
              </span>
              <span class="ript-destination-copy"><strong>ChatGPT</strong><small data-ript-destination-label>${escapeHtml(t("openAndFill"))}</small></span>
              <span class="ript-destination-arrow" aria-hidden="true">↗</span>
            </button>
            <button type="button" data-ript-destination="gemini" aria-label="${escapeHtml(t("openInGeminiAria"))}">
              <span class="ript-destination-icon ript-destination-icon--gemini" aria-hidden="true">
                <img src="${extensionUrl("assets/brands/gemini.png")}" alt="">
              </span>
              <span class="ript-destination-copy"><strong>Gemini</strong><small data-ript-destination-label>${escapeHtml(t("openAndFill"))}</small></span>
              <span class="ript-destination-arrow" aria-hidden="true">↗</span>
            </button>
            <button type="button" data-ript-destination="claude" aria-label="${escapeHtml(t("openInClaudeAria"))}">
              <span class="ript-destination-icon" aria-hidden="true">C</span>
              <span class="ript-destination-copy"><strong>Claude</strong><small data-ript-destination-label>${escapeHtml(t("openAndFill"))}</small></span>
              <span class="ript-destination-arrow" aria-hidden="true">↗</span>
            </button>
            <button type="button" data-ript-destination="midjourney" aria-label="${escapeHtml(t("openInMidjourneyAria"))}">
              <span class="ript-destination-icon" aria-hidden="true">MJ</span>
              <span class="ript-destination-copy"><strong>Midjourney</strong><small data-ript-destination-label>${escapeHtml(t("openAndFill"))}</small></span>
              <span class="ript-destination-arrow" aria-hidden="true">↗</span>
            </button>
          </div>
          <div class="ript-copy-fallback">
            <span>${escapeHtml(t("otherTools"))}</span>
            <button class="ript-copy-main" type="button" data-ript-copy-active>
              <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M8 7.5V6a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-1.5M6 8h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2Z"/></svg>
              <span data-ript-copy-label>${escapeHtml(t("copyPrompt"))}</span>
            </button>
          </div>
        </footer>
      </article>
    `);

    root.appendChild(panel);
    bindClose(root);
    bindSettings(root);
    bindResultControls(root, originalPrompt);
    bindDrag(root);
    updateSourceMeta(root, sourceUrl);
  }

  function createShell(point, html) {
    const wrapper = document.createElement("div");
    wrapper.className = "ript-panel";
    const position = getPanelPosition(point);
    wrapper.style.left = `${position.left}px`;
    wrapper.style.top = `${position.top}px`;
    wrapper.innerHTML = html;
    return wrapper;
  }

  function bindClose(root) {
    root.querySelector(".ript-close")?.addEventListener("click", () => {
      dismissPanel(root);
    });
  }

  function bindSettings(root) {
    root.querySelector("[data-ript-settings]")?.addEventListener("click", () => {
      void safeSendMessage({ type: "RIPT_OPEN_SETTINGS" });
    });
  }

  function dismissPanel(root) {
    stopVisualProgress();
    stopRewriteProgress();
    dragState = null;

    const panel = root.querySelector(".ript-panel");
    if (!panel) return;

    panel.classList.add("is-closing");
    window.setTimeout(() => {
      panel.remove();
    }, 150);
  }

  function bindDrag(root) {
    const panel = root.querySelector(".ript-panel");
    const handle = root.querySelector(".ript-drag-handle");
    if (!panel || !handle) return;

    handle.addEventListener("pointerdown", (event) => {
      if (event.target.closest("button, input, textarea")) return;
      dragState = {
        startX: event.clientX,
        startY: event.clientY,
        left: parseFloat(panel.style.left || "0"),
        top: parseFloat(panel.style.top || "0")
      };
      handle.setPointerCapture(event.pointerId);
      handle.classList.add("is-dragging");
    });

    handle.addEventListener("pointermove", (event) => {
      if (!dragState) return;
      const dx = event.clientX - dragState.startX;
      const dy = event.clientY - dragState.startY;
      const nextLeft = dragState.left + dx;
      const nextTop = dragState.top + dy;
      panel.style.left = `${clampToViewport(nextLeft, panel.offsetWidth)}px`;
      panel.style.top = `${clampToViewportTop(nextTop, panel.offsetHeight)}px`;
    });

    const stopDrag = () => {
      dragState = null;
      handle.classList.remove("is-dragging");
    };

    handle.addEventListener("pointerup", stopDrag);
    handle.addEventListener("pointercancel", stopDrag);
  }

  function bindResultControls(root, originalPrompt) {
    const textarea = root.querySelector("[data-ript-active-text]");
    const versionLabel = root.querySelector("[data-ript-version-label]");
    const restoreButton = root.querySelector("[data-ript-restore]");

    const updateVersionState = () => {
      const isModified = textarea.value.trim() !== originalPrompt.trim();
      if (versionLabel) versionLabel.textContent = isModified ? t("modifiedPrompt") : t("originalPrompt");
      if (restoreButton) restoreButton.hidden = !isModified;
      root.querySelector(".ript-version-bar")?.classList.toggle("is-modified", isModified);
    };

    textarea.addEventListener("input", updateVersionState);
    restoreButton?.addEventListener("click", () => {
      textarea.value = originalPrompt;
      updateVersionState();
      showToast(root, t("restoredOriginalToast"));
    });

    root.querySelector("[data-ript-copy-active]")?.addEventListener("click", async (event) => {
      const button = event.currentTarget;
      const label = button.querySelector("[data-ript-copy-label]");
      button.disabled = true;
      try {
        await copyText(textarea.value, textarea);
        showToast(root, t("copiedPromptToast"));
        if (label) label.textContent = t("copiedShort");
        window.setTimeout(() => {
          if (label) label.textContent = t("copyPrompt");
          button.disabled = false;
        }, 1500);
      } catch {
        textarea.focus();
        textarea.select();
        showToast(root, t("copyManually"), true);
        if (label) label.textContent = t("copyManually");
        window.setTimeout(() => {
          if (label) label.textContent = t("copyPrompt");
          button.disabled = false;
        }, 2200);
      }
    });

    root.querySelectorAll("[data-ript-destination]").forEach((button) => {
      button.addEventListener("click", () => {
        void openPromptDestination(root, textarea, button);
      });
    });

    bindRewriteControls(root, textarea, updateVersionState);
    updateVersionState();
  }

  async function openPromptDestination(root, textarea, button) {
    const destination = button.dataset.riptDestination;
    const labels = {
      chatgpt: "ChatGPT",
      gemini: "Gemini",
      claude: "Claude",
      midjourney: "Midjourney"
    };
    const label = labels[destination] || destination;
    const labelElement = button.querySelector("[data-ript-destination-label]");
    let resetDelay = 0;
    button.disabled = true;
    if (labelElement) labelElement.textContent = t("openingShort");

    try {
      await copyText(textarea.value, textarea);
      const response = await safeSendMessage({
        type: "RIPT_OPEN_PROMPT_DESTINATION",
        destination,
        prompt: textarea.value
      });
      if (!response?.ok) throw new Error(response?.message || t("openFailed"));
      if (response.permissionDenied) {
        resetDelay = 2400;
        if (labelElement) labelElement.textContent = t("permissionRequiredShort");
      }
      showToast(root, response.message || t("destinationOpened", [label]));
    } catch (error) {
      resetDelay = 2400;
      if (labelElement) labelElement.textContent = t("unableToOpenShort");
      showToast(root, error?.message || t("destinationOpenError", [label]), true);
    } finally {
      window.setTimeout(() => {
        button.disabled = false;
        if (labelElement) labelElement.textContent = t("openAndFill");
      }, resetDelay);
    }
  }

  function bindRewriteControls(root, textarea, updateVersionState) {
    const input = root.querySelector("[data-ript-rewrite-input]");
    const button = root.querySelector("[data-ript-rewrite]");
    const status = root.querySelector("[data-ript-rewrite-status]");
    if (!input || !button || !status || !textarea) return;

    button.addEventListener("click", async () => {
      const rewriteTarget = input.value.trim() || "";
      if (!rewriteTarget) {
        setRewriteStatus(status, t("rewriteTargetRequired"), true);
        return;
      }

      button.disabled = true;
      input.disabled = true;
      textarea.disabled = true;
      button.classList.add("is-loading");
      button.textContent = t("rewritingShort");
      setRewriteStatus(status, t("rewritingStatus"), false);
      startRewriteProgress(root);

      let response;
      try {
        response = await safeSendMessage({
          type: "RIPT_REWRITE_JSON_PROMPT",
          currentJson: textarea.value,
          rewriteTarget
        });
      } catch (error) {
        button.disabled = false;
        input.disabled = false;
        textarea.disabled = false;
        button.classList.remove("is-loading");
        button.textContent = t("applyChanges");
        finishRewriteProgress(root, "error");
        setRewriteStatus(status, error?.message || t("rewriteFailed"), true);
        return;
      }

      button.disabled = false;
      input.disabled = false;
      textarea.disabled = false;
      button.classList.remove("is-loading");
      button.textContent = t("applyChanges");

      if (!response?.ok) {
        finishRewriteProgress(root, "error");
        setRewriteStatus(status, response?.message || t("rewriteFailed"), true);
        return;
      }

      textarea.value = formatJsonText(response.json || textarea.value);
      updateVersionState?.();
      finishRewriteProgress(root, "ok");
      setRewriteStatus(status, t("rewriteComplete"), false);
    });
  }

  function updateSourceMeta(root, sourceUrl) {
    const meta = root.querySelector("[data-ript-source-meta]");
    const image = root.querySelector(".ript-result-source img");
    if (!meta) return;
    if (!sourceUrl || !image) {
      meta.textContent = t("webImage");
      return;
    }

    const renderDimensions = () => {
      const width = image.naturalWidth;
      const height = image.naturalHeight;
      meta.textContent = width && height ? `${width} × ${height}` : t("webImage");
    };
    if (image.complete) renderDimensions();
    image.addEventListener("load", renderDimensions, { once: true });
    image.addEventListener("error", () => {
      image.hidden = true;
      meta.textContent = t("webImage");
    }, { once: true });
  }

  function setRewriteStatus(status, message, isError) {
    if (!status) return;
    status.textContent = message;
    status.dataset.state = isError ? "error" : "ok";
  }

  function showToast(root, message, isError = false) {
    const existing = root.querySelector(".ript-toast");
    existing?.remove();

    const toast = document.createElement("div");
    toast.className = "ript-toast";
    toast.dataset.state = isError ? "error" : "ok";
    toast.textContent = message;
    root.appendChild(toast);

    window.setTimeout(() => {
      toast.classList.add("is-hiding");
      window.setTimeout(() => toast.remove(), 180);
    }, 1400);
  }

  function startVisualProgress(root) {
    stopVisualProgress();
    progressStartTime = Date.now();
    progressTimer = window.setInterval(() => {
      if (visualProgress >= 90) {
        visualProgress = 90;
        enterWaitingProgress(root);
        updateProgressLabel(root, t("generatingPromptWait"));
        return;
      }

      const elapsed = Date.now() - progressStartTime;
      const step = getProgressStep(visualProgress, elapsed);
      visualProgress = Math.min(90, visualProgress + step);
      renderProgress(root, visualProgress);
    }, 120);
  }

  function getProgressStep(progress, elapsed) {
    if (progress < 48) return 2.4;
    if (progress < 78) return 1.25;
    if (progress < 90) return 0.42;
    return 0;
  }

  function stopVisualProgress() {
    if (progressTimer) {
      window.clearInterval(progressTimer);
      progressTimer = null;
    }
  }

  function startRewriteProgress(root) {
    stopRewriteProgress();

    const track = root.querySelector("[data-ript-rewrite-progress]");
    const fill = root.querySelector("[data-ript-rewrite-progress-fill]");
    if (!track || !fill) return;

    let progress = 8;
    track.hidden = false;
    fill.classList.remove("is-waiting", "is-error");
    fill.style.width = `${progress}%`;

    rewriteProgressTimer = window.setInterval(() => {
      const step = progress < 46 ? 3.8 : progress < 72 ? 1.8 : 0.65;
      progress = Math.min(90, progress + step);
      fill.style.width = `${Math.round(progress)}%`;
      if (progress >= 88) {
        fill.classList.add("is-waiting");
      }
    }, 160);
  }

  function finishRewriteProgress(root, state) {
    stopRewriteProgress();

    const track = root.querySelector("[data-ript-rewrite-progress]");
    const fill = root.querySelector("[data-ript-rewrite-progress-fill]");
    if (!track || !fill) return;

    fill.classList.remove("is-waiting", "is-error");
    if (state === "error") {
      fill.classList.add("is-error");
    }
    fill.style.width = "100%";

    window.setTimeout(() => {
      track.hidden = true;
      fill.classList.remove("is-waiting", "is-error");
      fill.style.width = "0%";
    }, state === "error" ? 1200 : 650);
  }

  function stopRewriteProgress() {
    if (rewriteProgressTimer) {
      window.clearInterval(rewriteProgressTimer);
      rewriteProgressTimer = null;
    }
  }

  function renderProgress(root, value) {
    const percent = Math.round(value);
    const fill = root.querySelector(".ript-progress-fill");
    const number = root.querySelector("[data-ript-progress-number]");
    if (fill) fill.style.width = `${percent}%`;
    if (number) number.textContent = `${percent}%`;
  }

  function updateProgressLabel(root, label) {
    const labelEl = root.querySelector("[data-ript-progress-label]");
    if (labelEl) labelEl.textContent = label;
  }

  function enterWaitingProgress(root) {
    const fill = root.querySelector(".ript-progress-fill");
    const number = root.querySelector("[data-ript-progress-number]");
    if (fill) {
      fill.style.width = "100%";
      fill.classList.add("is-waiting");
    }
    if (number) number.textContent = t("generatingShort");
  }

  function getPanelPosition(point) {
    const width = Math.min(520, window.innerWidth - 24);
    const estimatedHeight = Math.min(720, window.innerHeight - 24);
    return {
      left: Math.max(12, window.innerWidth - width - 20),
      top: Math.max(12, Math.min(20, window.innerHeight - estimatedHeight - 12))
    };
  }

  function clampToViewport(left, width) {
    return Math.max(12, Math.min(left, window.innerWidth - width - 12));
  }

  function clampToViewportTop(top, height) {
    return Math.max(12, Math.min(top, window.innerHeight - height - 12));
  }

  function clampPoint(point) {
    return {
      x: Number.isFinite(point.x) ? Math.max(0, Math.min(point.x, window.innerWidth)) : 120,
      y: Number.isFinite(point.y) ? Math.max(0, Math.min(point.y, window.innerHeight)) : 120
    };
  }

  function formatJsonText(value) {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  async function copyText(value, sourceTextarea) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      if (sourceTextarea) {
        sourceTextarea.focus();
        sourceTextarea.select();
        if (document.execCommand("copy")) return;
      }

      const textarea = document.createElement("textarea");
      textarea.value = value;
      textarea.setAttribute("readonly", "");
      textarea.style.position = "fixed";
      textarea.style.left = "-9999px";
      textarea.style.top = "0";
      document.documentElement.appendChild(textarea);
      textarea.focus();
      textarea.select();
      textarea.setSelectionRange(0, textarea.value.length);
      const ok = document.execCommand("copy");
      textarea.remove();
      if (!ok) {
        throw new Error(t("copyFailed"));
      }
    }
  }

  function getShadowStyles() {
    return `
      :host {
        all: initial;
      }

      .ript-hover-badge {
        position: fixed;
        left: 0;
        top: 0;
        z-index: 2147483646;
        display: inline-flex;
        align-items: center;
        gap: 5px;
        min-height: 30px;
        padding: 4px 8px 4px 4px;
        border: 1px solid rgba(255, 255, 255, 0.35);
        border-radius: 9px;
        color: #fff;
        background: rgba(20, 24, 33, 0.92);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
        cursor: pointer;
        font: 650 11px/1 "SF Pro Text", -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei UI", sans-serif;
        letter-spacing: 0.02em;
        transform: translate3d(-9999px, -9999px, 0);
        transition: opacity 120ms ease, transform 120ms ease;
      }

      .ript-hover-badge[hidden] {
        display: none !important;
      }

      .ript-hover-badge:hover {
        background: rgba(207, 91, 58, 0.95);
        border-color: rgba(255, 255, 255, 0.5);
      }

      .ript-hover-badge img {
        width: 22px;
        height: 22px;
        border-radius: 6px;
        display: block;
        background: #fff;
      }

      .ript-hover-badge span {
        padding-right: 2px;
      }

      .ript-panel,
      .ript-panel * {
        box-sizing: border-box;
        font-family: "SF Pro Text", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", sans-serif;
        letter-spacing: 0;
        scrollbar-width: thin;
        scrollbar-color: rgba(124, 255, 58, 0.55) rgba(255, 255, 255, 0.08);
      }

      .ript-panel *::-webkit-scrollbar {
        width: 10px;
        height: 10px;
      }

      .ript-panel *::-webkit-scrollbar-track {
        background: rgba(255, 255, 255, 0.06);
        border-radius: 999px;
      }

      .ript-panel *::-webkit-scrollbar-thumb {
        background: rgba(124, 255, 58, 0.45);
        border: 2px solid rgba(15, 23, 42, 0.35);
        border-radius: 999px;
      }

      .ript-panel *::-webkit-scrollbar-thumb:hover {
        background: rgba(124, 255, 58, 0.68);
      }

      .ript-panel *::-webkit-scrollbar-corner {
        background: transparent;
      }

      .ript-panel {
        position: fixed;
        z-index: 2147483647;
        width: min(520px, calc(100vw - 24px));
        color: #f8fafc;
        transform-origin: top center;
        animation: ript-panel-in 180ms cubic-bezier(0.2, 0.85, 0.2, 1) both;
      }

      .ript-panel.is-closing {
        pointer-events: none;
        animation: ript-panel-out 150ms ease both;
      }

      @keyframes ript-panel-in {
        from {
          opacity: 0;
          transform: translateY(8px) scale(0.985);
        }
        to {
          opacity: 1;
          transform: translateY(0) scale(1);
        }
      }

      @keyframes ript-panel-out {
        from {
          opacity: 1;
          transform: translateY(0) scale(1);
        }
        to {
          opacity: 0;
          transform: translateY(6px) scale(0.985);
        }
      }

      .ript-panel:has(.ript-card--loading) {
        width: min(360px, calc(100vw - 24px));
      }

      .ript-card {
        position: relative;
        max-height: min(720px, calc(100vh - 24px));
        overflow: auto;
        padding: 22px;
        border: 1px solid rgba(255, 255, 255, 0.16);
        border-radius: 28px;
        background: rgba(17, 24, 39, 0.86);
        box-shadow: 0 22px 54px rgba(0, 0, 0, 0.32);
        backdrop-filter: blur(36px) saturate(1.28);
        -webkit-backdrop-filter: blur(36px) saturate(1.28);
      }

      .ript-card--compact {
        min-height: 122px;
      }

      .ript-card--loading {
        min-height: 118px;
        padding: 18px;
      }

      .ript-card--binding {
        min-height: 368px;
      }

      .ript-head {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 14px;
        cursor: grab;
        margin-bottom: 14px;
        touch-action: none;
      }

      .ript-head.is-dragging {
        cursor: grabbing;
      }

      .ript-panel:has(.ript-head.is-dragging) .ript-card {
        transform: scale(0.992);
      }

      .ript-title-row {
        display: flex;
        align-items: center;
        gap: 12px;
        min-width: 0;
      }

      .ript-card h2 {
        margin: 0;
        color: #f8fafc;
        font-size: 18px;
        line-height: 1.3;
        font-weight: 700;
      }

      .ript-close {
        width: 30px;
        height: 30px;
        flex: 0 0 30px;
        border: 1px solid rgba(255, 255, 255, 0.16);
        border-radius: 18px;
        color: #e5e7eb;
        background: rgba(31, 41, 55, 0.82);
        cursor: pointer;
        font-size: 20px;
        line-height: 26px;
        transition: background 140ms ease, border-color 140ms ease, transform 140ms ease;
      }

      .ript-close:hover {
        background: rgba(75, 85, 99, 0.9);
        transform: scale(1.04);
      }

      .ript-muted {
        margin: 0 36px 18px 0;
        color: #cbd5e1;
        font-size: 13px;
        line-height: 1.55;
      }

      .ript-input-field {
        display: block;
        margin-top: 13px;
      }

      .ript-input-field span {
        display: block;
        margin-bottom: 7px;
        color: #e5e7eb;
        font-size: 12px;
        font-weight: 600;
      }

      .ript-input-field input {
        display: block;
        width: 100%;
        min-height: 42px;
        border: 1px solid rgba(255, 255, 255, 0.16);
        border-radius: 999px;
        padding: 0 12px;
        color: #f8fafc;
        background: rgba(15, 23, 42, 0.78);
        outline: none;
        font-size: 13px;
        transition: border-color 140ms ease, box-shadow 140ms ease, opacity 140ms ease;
      }

      .ript-input-field input:focus,
      .ript-result-text:focus {
        border-color: #7cff3a;
        box-shadow: 0 0 0 3px rgba(124, 255, 58, 0.12);
      }

      .ript-input-field input:disabled,
      .ript-rewrite input:disabled,
      .ript-result-text:disabled {
        cursor: wait;
        opacity: 0.64;
      }

      .ript-status {
        min-height: 18px;
        margin: 10px 0 0;
        color: #7cff3a;
        font-size: 12px;
        line-height: 1.5;
      }

      .ript-status[data-state="error"] {
        color: #fecaca;
      }

      .ript-primary,
      .ript-copy-main {
        position: relative;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
        min-height: 40px;
        border: 1px solid #7cff3a;
        border-radius: 999px;
        color: #07110a;
        background: #7cff3a;
        cursor: pointer;
        font-size: 13px;
        font-weight: 700;
        transition: background 140ms ease, border-color 140ms ease, color 140ms ease, opacity 140ms ease, transform 140ms ease;
      }

      .ript-primary {
        width: 100%;
        margin-top: 12px;
      }

      .ript-primary:hover,
      .ript-copy-main:hover {
        background: #9aff66;
        transform: translateY(-1px);
      }

      .ript-primary:disabled,
      .ript-secondary:disabled {
        cursor: wait;
        opacity: 0.72;
        transform: none;
      }

      .ript-primary.is-loading::before,
      .ript-secondary.is-loading::before {
        content: "";
        width: 13px;
        height: 13px;
        border: 2px solid currentColor;
        border-right-color: transparent;
        border-radius: 999px;
        animation: ript-spin 760ms linear infinite;
      }

      @keyframes ript-spin {
        to { transform: rotate(360deg); }
      }

      .ript-progress-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 14px;
        padding-right: 42px;
      }

      .ript-progress-head h2 {
        margin-bottom: 12px;
      }

      .ript-progress-head span {
        margin-bottom: 12px;
        color: #cbd5e1;
        font-size: 13px;
        font-weight: 700;
      }

      .ript-progress-track {
        position: relative;
        height: 10px;
        overflow: hidden;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.16);
      }

      .ript-progress-fill {
        display: block;
        height: 100%;
        border-radius: inherit;
        background: #7cff3a;
        transition: width 260ms ease;
      }

      .ript-progress-fill.is-waiting {
        width: 100% !important;
        background: linear-gradient(90deg, rgba(124, 255, 58, 0.28), #7cff3a, rgba(124, 255, 58, 0.28));
        background-size: 180% 100%;
        animation: ript-waiting 1.15s linear infinite;
      }

      @keyframes ript-waiting {
        from { background-position: 180% 0; }
        to { background-position: -180% 0; }
      }

      .ript-progress-label,
      .ript-error {
        margin: 12px 0 0;
        font-size: 13px;
        line-height: 1.55;
      }

      .ript-progress-label {
        color: #cbd5e1;
      }

      .ript-error {
        color: #fecaca;
      }

      .ript-result-card {
        display: flex;
        flex-direction: column;
        padding: 22px 22px 0;
        overflow: hidden;
      }

      .ript-result-header {
        display: block;
        width: 100%;
        padding: 0;
      }

      .ript-result-header h2 {
        margin: 0;
      }

      .ript-result-header p {
        margin: 6px 0 0;
        color: #cbd5e1;
        font-size: 12px;
        text-align: left;
      }

      .ript-result-text {
        display: block;
        width: calc(100% - 40px);
        min-height: 260px;
        margin: 20px;
        resize: vertical;
        border: 1px solid rgba(255, 255, 255, 0.16);
        border-radius: 18px;
        padding: 14px;
        color: #f8fafc;
        background: rgba(15, 23, 42, 0.72);
        outline: none;
        font-size: 14px;
        line-height: 1.65;
        transition: border-color 140ms ease, box-shadow 140ms ease, opacity 140ms ease;
      }

      .ript-result-footer {
        position: static;
        display: block;
        margin: 0 -22px;
        padding: 12px 42px 20px;
        background: linear-gradient(180deg, rgba(17, 24, 39, 0), rgba(17, 24, 39, 0.94) 34%, rgba(17, 24, 39, 0.99));
        backdrop-filter: blur(22px) saturate(1.2);
        -webkit-backdrop-filter: blur(22px) saturate(1.2);
      }

      .ript-rewrite {
        display: grid;
        grid-template-columns: 1fr 92px;
        gap: 8px;
        padding: 0 20px 8px;
      }

      .ript-rewrite input {
        min-height: 34px;
        border: 1px solid rgba(255, 255, 255, 0.22);
        border-radius: 999px;
        padding: 0 10px;
        color: #f8fafc;
        background: transparent;
        outline: none;
        font-size: 12px;
        transition: border-color 140ms ease, box-shadow 140ms ease, opacity 140ms ease;
      }

      .ript-rewrite input:focus {
        border-color: #7cff3a;
        box-shadow: 0 0 0 3px rgba(124, 255, 58, 0.12);
      }

      .ript-rewrite-progress {
        height: 8px;
        margin: 0 20px 8px;
        overflow: hidden;
        border-radius: 999px;
        background: rgba(255, 255, 255, 0.13);
      }

      .ript-rewrite-progress[hidden] {
        display: none;
      }

      .ript-rewrite-progress-fill {
        display: block;
        height: 100%;
        border-radius: inherit;
        background: #7cff3a;
        transition: width 220ms ease;
      }

      .ript-rewrite-progress-fill.is-waiting {
        background: linear-gradient(90deg, rgba(124, 255, 58, 0.28), #7cff3a, rgba(124, 255, 58, 0.28));
        background-size: 180% 100%;
        animation: ript-waiting 1.15s linear infinite;
      }

      .ript-rewrite-progress-fill.is-error {
        background: #fca5a5;
      }

      .ript-rewrite-status {
        min-height: 16px;
        margin: 0;
        padding: 0 20px 8px;
        color: #7cff3a;
        font-size: 12px;
        line-height: 1.5;
      }

      .ript-rewrite-status[data-state="error"] {
        color: #fecaca;
      }

      .ript-copy-main {
        width: 100%;
        min-height: 42px;
      }

      .ript-secondary {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 7px;
        min-height: 34px;
        border: 1px solid rgba(124, 255, 58, 0.72);
        border-color: rgba(124, 255, 58, 0.72);
        border-radius: 999px;
        color: #7cff3a;
        background: transparent;
        cursor: pointer;
        font-size: 12px;
        font-weight: 700;
        transition: background 140ms ease, border-color 140ms ease, color 140ms ease, opacity 140ms ease, transform 140ms ease;
      }

      .ript-secondary:hover {
        color: #07110a;
        background: #7cff3a;
        transform: translateY(-1px);
      }

      .ript-toast {
        position: fixed;
        left: 50%;
        bottom: 24px;
        z-index: 2147483647;
        padding: 9px 13px;
        border: 1px solid rgba(124, 255, 58, 0.45);
        border-radius: 999px;
        color: #ecfccb;
        background: rgba(15, 23, 42, 0.92);
        box-shadow: 0 14px 32px rgba(0, 0, 0, 0.28);
        font-size: 12px;
        font-weight: 700;
        line-height: 1;
        transform: translateX(-50%);
        animation: ript-toast-in 180ms ease both;
      }

      .ript-toast[data-state="error"] {
        border-color: rgba(252, 165, 165, 0.5);
        color: #fecaca;
      }

      .ript-toast.is-hiding {
        animation: ript-toast-out 180ms ease both;
      }

      @keyframes ript-toast-in {
        from {
          opacity: 0;
          transform: translate(-50%, 8px);
        }
        to {
          opacity: 1;
          transform: translate(-50%, 0);
        }
      }

      @keyframes ript-toast-out {
        from {
          opacity: 1;
          transform: translate(-50%, 0);
        }
        to {
          opacity: 0;
          transform: translate(-50%, 8px);
        }
      }

      @media (max-width: 520px) {
        .ript-rewrite {
          grid-template-columns: 1fr;
        }

        .ript-copy-main {
          min-height: 42px;
        }
      }

      .ript-panel,
      .ript-panel * {
        font-family: "SF Pro Text", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", sans-serif;
        scrollbar-color: rgba(206, 93, 61, 0.54) rgba(39, 37, 31, 0.08);
      }

      .ript-panel {
        width: min(520px, calc(100vw - 24px));
        color: #27251f;
        transform-origin: right top;
      }

      .ript-card {
        max-height: min(760px, calc(100vh - 32px));
        padding: 24px;
        border: 1px solid rgba(255, 255, 255, 0.84);
        border-radius: 24px 24px 8px 24px;
        color: #27251f;
        background:
          radial-gradient(circle at 100% 0, rgba(206, 93, 61, 0.08), transparent 17rem),
          rgba(249, 247, 242, 0.96);
        box-shadow: 0 28px 80px rgba(56, 43, 31, 0.22), inset 0 1px 0 #fff;
        backdrop-filter: blur(24px) saturate(1.08);
        -webkit-backdrop-filter: blur(24px) saturate(1.08);
      }

      .ript-card--loading {
        min-height: 132px;
        padding: 20px;
      }

      .ript-card--binding {
        min-height: 410px;
      }

      .ript-head {
        align-items: center;
        margin-bottom: 20px;
      }

      .ript-heading-lockup {
        display: flex;
        min-width: 0;
        align-items: center;
        gap: 12px;
      }

      .ript-heading-lockup > div {
        min-width: 0;
      }

      .ript-heading-lockup small,
      .ript-result-source span,
      .ript-result-editor > span {
        display: block;
        color: #8b8174;
        font-family: "SFMono-Regular", Consolas, monospace;
        font-size: 9px;
        font-weight: 700;
        letter-spacing: 0.09em;
        line-height: 1.4;
        text-transform: uppercase;
      }

      .ript-mark {
        display: grid;
        width: 34px;
        height: 34px;
        flex: 0 0 34px;
        place-items: center;
        border-radius: 10px 10px 3px 10px;
        color: #fffaf4;
        background: #ce5d3d;
        font-size: 18px;
      }

      .ript-brand-mark {
        display: block;
        width: 36px;
        height: 36px;
        flex: 0 0 36px;
        object-fit: contain;
      }

      .ript-mark--error {
        background: #a44338;
      }

      .ript-card h2 {
        color: #27251f;
        font-size: 18px;
        font-weight: 650;
        letter-spacing: -0.035em;
      }

      .ript-heading-lockup h2 {
        margin-top: 2px;
      }

      .ript-head-actions {
        display: flex;
        align-items: center;
        gap: 7px;
      }

      .ript-settings {
        min-height: 30px;
        padding: 0 9px;
        border: 0;
        border-radius: 8px;
        color: #726d63;
        background: transparent;
        cursor: pointer;
        font-size: 10px;
        font-weight: 650;
        transition: color 180ms ease, background 180ms ease;
      }

      .ript-settings:hover {
        color: #27251f;
        background: #ebe5da;
      }

      .ript-close {
        width: 30px;
        height: 30px;
        border-color: #d8d1c5;
        border-radius: 9px 9px 3px 9px;
        color: #625d54;
        background: #eee9df;
        line-height: 25px;
      }

      .ript-close:hover {
        border-color: #c9bfb2;
        background: #e4ddd1;
      }

      .ript-muted,
      .ript-progress-label {
        color: #726d63;
      }

      .ript-muted {
        margin-right: 26px;
      }

      .ript-input-field span {
        color: #4f4b43;
        font-size: 11px;
      }

      .ript-input-field input,
      .ript-rewrite input,
      .ript-result-text {
        border-color: #d8d1c5;
        border-radius: 11px;
        color: #27251f;
        background: rgba(255, 255, 255, 0.74);
      }

      .ript-input-field input {
        min-height: 44px;
        padding: 0 13px;
      }

      .ript-input-field input:focus,
      .ript-rewrite input:focus,
      .ript-result-text:focus {
        border-color: #ce5d3d;
        box-shadow: 0 0 0 4px rgba(206, 93, 61, 0.12);
      }

      .ript-status,
      .ript-rewrite-status {
        color: #2e6a50;
      }

      .ript-status[data-state="error"],
      .ript-rewrite-status[data-state="error"],
      .ript-error {
        color: #a44338;
      }

      .ript-primary,
      .ript-copy-main {
        min-height: 42px;
        border-color: #ce5d3d;
        border-radius: 11px 11px 4px 11px;
        color: #fffaf4;
        background: #ce5d3d;
        box-shadow: 0 10px 22px rgba(164, 66, 42, 0.18);
      }

      .ript-primary:hover,
      .ript-copy-main:hover {
        border-color: #a8422a;
        background: #a8422a;
      }

      .ript-secondary {
        min-height: 38px;
        border-color: #c9bfb2;
        border-radius: 10px 10px 4px 10px;
        color: #4f4b43;
        background: #eee9df;
      }

      .ript-secondary:hover {
        border-color: #ce5d3d;
        color: #fffaf4;
        background: #ce5d3d;
      }

      .ript-progress-track,
      .ript-rewrite-progress {
        height: 7px;
        border-radius: 3px;
        background: #ded7cc;
      }

      .ript-progress-fill,
      .ript-rewrite-progress-fill {
        border-radius: 3px;
        background: #ce5d3d;
      }

      .ript-progress-fill.is-waiting,
      .ript-rewrite-progress-fill.is-waiting {
        background: linear-gradient(90deg, rgba(206, 93, 61, 0.2), #ce5d3d, rgba(206, 93, 61, 0.2));
      }

      .ript-result-card {
        display: block;
        padding: 24px;
        overflow: auto;
      }

      .ript-result-header {
        width: auto;
      }

      .ript-result-source {
        display: grid;
        grid-template-columns: auto 1fr;
        align-items: center;
        gap: 12px;
        margin: 2px 0 18px;
        padding: 10px;
        border-radius: 12px 12px 4px 12px;
        background: #eee9df;
      }

      .ript-result-source img {
        width: 54px;
        height: 46px;
        border-radius: 8px 8px 3px 8px;
        object-fit: cover;
        background: #ded7cc;
      }

      .ript-result-source strong {
        display: block;
        margin-top: 4px;
        color: #4f4b43;
        font-size: 11px;
        font-weight: 650;
      }

      .ript-result-editor {
        display: grid;
        gap: 8px;
      }

      .ript-result-text {
        display: block;
        width: 100%;
        min-height: 300px;
        margin: 0;
        padding: 14px;
        font-family: "SFMono-Regular", Consolas, "Liberation Mono", monospace;
        font-size: 12px;
        line-height: 1.7;
      }

      .ript-rewrite {
        grid-template-columns: 1fr 90px;
        gap: 8px;
        padding: 12px 0 8px;
      }

      .ript-rewrite input {
        min-height: 38px;
        padding: 0 11px;
      }

      .ript-rewrite-progress {
        margin: 0 0 8px;
      }

      .ript-rewrite-status {
        padding: 0;
      }

      .ript-result-footer {
        position: static;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 16px;
        margin: 8px 0 0;
        padding: 14px 0 0;
        border-top: 1px solid #d8d1c5;
        background: transparent;
        backdrop-filter: none;
      }

      .ript-result-footer p {
        max-width: 260px;
        margin: 0;
        color: #8b8174;
        font-size: 10px;
        line-height: 1.5;
      }

      .ript-copy-main {
        width: auto;
        min-width: 118px;
        padding: 0 17px;
      }

      .ript-toast {
        border-color: rgba(206, 93, 61, 0.42);
        border-radius: 10px 10px 4px 10px;
        color: #fffaf4;
        background: rgba(39, 37, 31, 0.94);
        box-shadow: 0 14px 34px rgba(56, 43, 31, 0.24);
      }

      .ript-picker-ui,
      .ript-picker-ui * {
        box-sizing: border-box;
        font-family: "SF Pro Text", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", sans-serif;
      }

      .ript-picker-ui {
        position: fixed;
        inset: 0;
        z-index: 2147483646;
        width: 100vw;
        height: 100vh;
        pointer-events: none;
      }

      .ript-picker-bar {
        position: fixed;
        top: 18px;
        left: 50%;
        display: grid;
        grid-template-columns: 34px minmax(170px, 1fr) auto auto 30px;
        align-items: center;
        gap: 10px;
        min-width: min(470px, calc(100vw - 24px));
        padding: 9px 10px 9px 9px;
        border: 1px solid rgba(255, 255, 255, 0.82);
        border-radius: 16px 16px 6px 16px;
        color: #27251f;
        background: rgba(249, 247, 242, 0.96);
        box-shadow: 0 18px 50px rgba(56, 43, 31, 0.25);
        backdrop-filter: blur(20px);
        pointer-events: auto;
        transform: translateX(-50%);
        animation: ript-panel-in 180ms cubic-bezier(0.2, 0.85, 0.2, 1) both;
      }

      .ript-picker-brand {
        display: block;
        width: 34px;
        height: 34px;
        object-fit: contain;
      }

      .ript-picker-bar strong,
      .ript-picker-bar small {
        display: block;
      }

      .ript-picker-bar strong {
        font-size: 12px;
        font-weight: 700;
      }

      .ript-picker-bar small {
        margin-top: 2px;
        color: #8b8174;
        font-size: 10px;
      }

      .ript-picker-bar kbd {
        padding: 4px 6px;
        border: 1px solid #d8d1c5;
        border-radius: 5px;
        color: #8b8174;
        background: #eee9df;
        font-family: "SFMono-Regular", Consolas, monospace;
        font-size: 9px;
        box-shadow: 0 1px 0 #c9bfb2;
      }

      .ript-picker-bar button {
        min-height: 30px;
        border: 0;
        border-radius: 8px;
        color: #625d54;
        background: transparent;
        cursor: pointer;
        font-size: 10px;
        font-weight: 650;
      }

      .ript-picker-bar button:hover {
        color: #27251f;
        background: #e9e3d9;
      }

      .ript-picker-bar [data-ript-picker-close] {
        font-size: 18px;
      }

      .ript-picker-outline {
        position: fixed;
        top: 0;
        left: 0;
        border: 3px solid #ce5d3d;
        border-radius: 8px;
        box-shadow: 0 0 0 3px rgba(255, 250, 244, 0.86), 0 12px 30px rgba(56, 43, 31, 0.2);
        pointer-events: none;
        transition: width 80ms ease, height 80ms ease, transform 80ms ease;
      }

      .ript-picker-outline[hidden] {
        display: none;
      }

      .ript-picker-outline span {
        position: absolute;
        right: -3px;
        bottom: -3px;
        padding: 7px 10px;
        border-radius: 8px 0 5px 0;
        color: #fffaf4;
        background: #ce5d3d;
        font-size: 10px;
        font-weight: 700;
      }

      .ript-panel button:focus-visible,
      .ript-panel input:focus-visible,
      .ript-panel textarea:focus-visible,
      .ript-picker-bar button:focus-visible {
        outline: 3px solid rgba(206, 93, 61, 0.25);
        outline-offset: 2px;
      }

      @media (max-width: 560px) {
        .ript-result-footer {
          align-items: stretch;
          flex-direction: column;
        }

        .ript-copy-main {
          width: 100%;
        }

        .ript-picker-bar {
          grid-template-columns: 34px minmax(120px, 1fr) auto 30px;
          min-width: calc(100vw - 24px);
        }

        .ript-picker-bar kbd {
          display: none;
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .ript-panel,
        .ript-panel *,
        .ript-picker-ui,
        .ript-picker-ui * {
          animation-duration: 1ms !important;
          transition-duration: 1ms !important;
        }
      }

      /* Confirmed image selection */
      .ript-picker-outline.is-locked {
        border-color: #e75e3d;
        box-shadow: 0 0 0 3px rgba(255, 250, 244, 0.9), 0 16px 34px rgba(98, 54, 38, 0.24);
      }

      .ript-picker-confirm {
        position: absolute;
        top: calc(100% - 1px);
        left: -3px;
        display: flex;
        width: calc(100% + 6px);
        min-width: 310px;
        min-height: 54px;
        align-items: center;
        gap: 9px;
        padding: 8px 10px 8px 14px;
        border: 3px solid #e75e3d;
        border-top-width: 1px;
        border-radius: 0 0 9px 9px;
        color: #27251f;
        background: rgba(251, 249, 244, 0.98);
        box-shadow: 0 14px 28px rgba(56, 43, 31, 0.18);
        pointer-events: auto;
      }

      .ript-picker-confirm[hidden] {
        display: none;
      }

      .ript-picker-outline.is-above .ript-picker-confirm {
        top: auto;
        bottom: calc(100% - 1px);
        border-top-width: 3px;
        border-bottom-width: 1px;
        border-radius: 9px 9px 0 0;
      }

      .ript-picker-outline .ript-picker-confirm span {
        position: static;
        min-width: 0;
        flex: 1;
        padding: 0;
        border-radius: 0;
        color: #4f4b43;
        background: transparent;
        font-size: 11px;
        font-weight: 650;
        white-space: nowrap;
      }

      .ript-picker-confirm button {
        min-height: 34px;
        padding: 0 12px;
        border: 0;
        border-radius: 9px 9px 3px 9px;
        cursor: pointer;
        font-size: 11px;
        font-weight: 700;
        transition: transform 160ms ease, background 160ms ease, color 160ms ease;
      }

      .ript-picker-confirm [data-ript-picker-analyze] {
        color: #fffaf4;
        background: #e75e3d;
      }

      .ript-picker-confirm [data-ript-picker-analyze]:hover {
        background: #c8492f;
        transform: translateY(-1px);
      }

      .ript-picker-confirm [data-ript-picker-reselect] {
        padding-inline: 7px;
        color: #726d63;
        background: transparent;
      }

      .ript-picker-confirm [data-ript-picker-reselect]:hover {
        color: #27251f;
        background: #eee9df;
      }

      /* Prompt editing workbench */
      .ript-result-card {
        max-height: calc(100vh - 32px);
        padding: 24px 24px 0;
      }

      .ript-result-card > .ript-head {
        padding-bottom: 18px;
        border-bottom: 1px solid #d8d1c5;
      }

      .ript-result-header h2 {
        margin: 0;
        font-size: 20px;
        letter-spacing: -0.045em;
      }

      .ript-result-header p {
        display: flex;
        align-items: center;
        gap: 5px;
        margin: 5px 0 0;
        color: #726d63;
        font-size: 11px;
      }

      .ript-result-header p span {
        display: grid;
        width: 16px;
        height: 16px;
        place-items: center;
        border-radius: 50%;
        color: #fff;
        background: #59a56f;
        font-size: 9px;
        font-weight: 800;
      }

      .ript-result-source {
        display: grid;
        grid-template-columns: 66px 1fr;
        gap: 15px;
        margin: 0 -24px 20px;
        padding: 0 24px 20px;
        border-bottom: 1px solid #d8d1c5;
        border-radius: 0;
        background: transparent;
      }

      .ript-result-source img {
        width: 66px;
        height: 66px;
        border-radius: 10px 10px 3px 10px;
      }

      .ript-result-source > div {
        align-self: center;
      }

      .ript-result-source strong {
        color: #27251f;
        font-size: 13px;
        font-weight: 700;
      }

      .ript-result-source span {
        display: block;
        margin-top: 6px;
        color: #726d63;
        background: transparent;
        font-family: "SFMono-Regular", Consolas, monospace;
        font-size: 11px;
        font-weight: 500;
        letter-spacing: 0;
        text-transform: none;
      }

      .ript-result-editor,
      .ript-rewrite-section {
        display: block;
      }

      .ript-result-editor h3,
      .ript-rewrite-section h3 {
        margin: 0 0 9px;
        color: #27251f;
        font-size: 13px;
        font-weight: 700;
        letter-spacing: -0.02em;
      }

      .ript-version-bar {
        display: flex;
        min-height: 38px;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 0 12px;
        border: 1px solid #d8d1c5;
        border-bottom: 0;
        border-radius: 11px 11px 0 0;
        color: #726d63;
        background: #f4f0e8;
        font-size: 10px;
      }

      .ript-version-bar strong {
        color: #4f4b43;
        font-weight: 700;
      }

      .ript-version-bar.is-modified strong::before {
        display: inline-block;
        width: 7px;
        height: 7px;
        margin-right: 6px;
        border-radius: 50%;
        background: #59a56f;
        content: "";
      }

      .ript-version-bar button {
        padding: 5px 0;
        border: 0;
        color: #ce5d3d;
        background: transparent;
        cursor: pointer;
        font-size: 10px;
        font-weight: 700;
      }

      .ript-version-bar button:hover {
        text-decoration: underline;
        text-underline-offset: 3px;
      }

      .ript-result-text {
        min-height: 295px;
        max-height: 42vh;
        border-radius: 0 0 11px 11px;
        background: rgba(255, 255, 255, 0.64);
        font-size: 11px;
        line-height: 1.72;
        tab-size: 2;
      }

      .ript-rewrite-section {
        margin-top: 15px;
      }

      .ript-rewrite {
        padding: 0;
      }

      .ript-rewrite-status {
        min-height: 0;
        padding-top: 2px;
      }

      .ript-result-footer {
        position: static;
        display: grid;
        width: auto;
        align-items: stretch;
        justify-content: stretch;
        gap: 10px;
        margin: 12px -24px 0;
        padding: 14px 24px 18px;
        border-top: 1px solid #d8d1c5;
        background: rgba(249, 247, 242, 0.97);
        box-shadow: none;
        backdrop-filter: none;
        -webkit-backdrop-filter: none;
      }

      .ript-destination-heading {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 12px;
      }

      .ript-destination-heading strong {
        color: #27251f;
        font-size: 12px;
        font-weight: 750;
        letter-spacing: -0.02em;
      }

      .ript-destination-heading span {
        color: #8b8174;
        font-size: 9px;
        line-height: 1.4;
        text-align: right;
      }

      .ript-destination-actions {
        display: grid;
        width: 100%;
        grid-template-columns: 1fr 1fr;
        gap: 9px;
      }

      .ript-destination-actions button {
        display: grid;
        min-height: 56px;
        grid-template-columns: 34px minmax(0, 1fr) auto;
        align-items: center;
        gap: 9px;
        border: 1px solid #d8d1c5;
        border-radius: 10px 10px 4px 10px;
        padding: 7px 10px;
        color: #3f3b34;
        background: rgba(255, 255, 255, 0.76);
        cursor: pointer;
        text-align: left;
        transition: border-color 180ms ease, background 180ms ease, box-shadow 180ms ease, transform 180ms ease;
      }

      .ript-destination-actions button:hover {
        border-color: #ce5d3d;
        color: #3f3b34;
        background: #fffaf4;
        box-shadow: 0 8px 20px rgba(164, 66, 42, 0.12);
        transform: translateY(-1px);
      }

      .ript-destination-actions button:active {
        box-shadow: none;
        transform: translateY(1px);
      }

      .ript-destination-actions button:disabled {
        cursor: wait;
        opacity: 0.65;
        transform: none;
      }

      .ript-destination-icon {
        display: grid;
        width: 34px;
        height: 34px;
        place-items: center;
        border-radius: 9px 9px 3px 9px;
        color: #ce5d3d;
        background: #f1e8df;
      }

      .ript-destination-icon img {
        display: block;
        width: 22px;
        height: 22px;
        object-fit: contain;
      }

      .ript-destination-copy {
        display: grid;
        min-width: 0;
        gap: 2px;
      }

      .ript-destination-copy strong {
        overflow: hidden;
        color: #27251f;
        font-size: 11px;
        font-weight: 750;
        letter-spacing: -0.01em;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .ript-destination-copy small {
        color: #8b8174;
        font-size: 9px;
        font-weight: 550;
      }

      .ript-destination-arrow {
        align-self: start;
        color: #a79d90;
        font-size: 13px;
        line-height: 1;
      }

      .ript-copy-fallback {
        display: flex;
        min-height: 44px;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        margin-top: 1px;
        padding-top: 10px;
        border-top: 1px solid #e3ddd3;
      }

      .ript-copy-fallback > span {
        color: #8b8174;
        font-size: 10px;
      }

      .ript-copy-main {
        width: auto;
        min-width: 116px;
        min-height: 36px;
        gap: 7px;
        border-color: #c9bfb2;
        border-radius: 9px 9px 3px 9px;
        padding: 0 12px;
        color: #4f4b43;
        background: transparent;
        box-shadow: none;
        font-size: 10px;
      }

      .ript-copy-main svg {
        width: 15px;
        height: 15px;
        fill: none;
        stroke: currentColor;
        stroke-linecap: round;
        stroke-linejoin: round;
        stroke-width: 1.7;
      }

      .ript-copy-main:hover {
        border-color: #ce5d3d;
        color: #ce5d3d;
        background: #fffaf4;
        box-shadow: none;
      }

      @media (max-width: 560px) {
        .ript-picker-confirm {
          min-width: min(340px, calc(100vw - 24px));
        }

        .ript-destination-actions {
          grid-template-columns: 1fr;
        }

        .ript-destination-heading span {
          display: none;
        }
      }
    `;
  }
})();
