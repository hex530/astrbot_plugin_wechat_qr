const bridge = window.AstrBotPluginView || window.AstrBotPluginPage;
const POLL_MS = 2000;
const $ = (id) => document.getElementById(id);

const state = {
  platforms: [],
  maxQrAge: 120,
  selected: "",
  qrCache: new Map(),
  fetching: new Map(),
  qrErrors: new Map(),
  tabButtons: new Map(),
  checking: false,
  loaded: false,
  error: "",
  lastOkAt: 0,
};

let refreshFlashTimer = null;

function setText(id, text) {
  const node = $(id);
  if (node) node.textContent = String(text ?? "");
}

function show(id, visible) {
  const node = $(id);
  if (node) node.hidden = !visible;
}

function normalizePlatform(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const qr = source.qr && typeof source.qr === "object" ? source.qr : {};
  return {
    id: String(source.id ?? ""),
    autoLogin: Boolean(source.autoLogin),
    qr: {
      exists: Boolean(qr.exists),
      ready: Boolean(qr.ready),
      stale: Boolean(qr.stale),
      size: Number(qr.size) || 0,
      ageSeconds: Math.max(0, Number(qr.ageSeconds) || 0),
      version: String(qr.version ?? ""),
      error: qr.error ? String(qr.error) : "",
    },
  };
}

function qrState(platform) {
  const qr = platform.qr;
  if (qr.error) return { key: "error", label: "读取失败", tone: "warn" };
  if (!qr.exists) return { key: "missing", label: "等待二维码", tone: "muted" };
  if (!qr.ready) return { key: "preparing", label: "正在生成", tone: "muted" };
  const cached = state.qrCache.get(platform.id);
  const fetchError = state.qrErrors.get(platform.id);
  if (
    fetchError &&
    fetchError.version === qr.version &&
    !(cached && cached.version === qr.version)
  ) {
    return {
      key: "error",
      label: "读取失败",
      tone: "warn",
      message: fetchError.message,
    };
  }
  if (qr.stale) return { key: "stale", label: "可能已过期", tone: "warn" };
  return { key: "fresh", label: "可以扫码", tone: "ok" };
}

function toneClass(tone) {
  if (tone === "ok") return "is-ok";
  if (tone === "warn") return "is-warn";
  return "";
}

function ageText(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total <= 1) return "刚刚生成";
  if (total < 60) return `${total} 秒前生成`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return rest ? `${minutes} 分 ${rest} 秒前生成` : `${minutes} 分钟前生成`;
}

function shortAge(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total <= 1) return "刚刚";
  if (total < 60) return `${total} 秒前`;
  return `${Math.floor(total / 60)} 分钟前`;
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (!value) return "—";
  if (value < 1024) return `${value} B`;
  return `${(value / 1024).toFixed(1)} KB`;
}

function formatClock(timestamp) {
  if (!timestamp) return "—";
  try {
    return new Date(timestamp).toLocaleTimeString("zh-CN", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
  } catch (error) {
    return "—";
  }
}

function describeError(error) {
  if (error && typeof error === "object") {
    if (error.message) return String(error.message);
    if (error.data && error.data.message) return String(error.data.message);
    if (error.status) return `接口返回 HTTP ${error.status}`;
  }
  if (error === undefined || error === null || error === "") return "未知错误";
  return String(error);
}

function selectedPlatform() {
  return state.platforms.find((platform) => platform.id === state.selected) || null;
}

function pruneCaches() {
  const current = new Map(state.platforms.map((platform) => [platform.id, platform]));
  for (const [id, entry] of [...state.qrCache]) {
    const platform = current.get(id);
    if (!platform || !platform.qr.ready || platform.qr.version !== entry.version) {
      state.qrCache.delete(id);
    }
  }
  for (const [id, version] of [...state.fetching]) {
    const platform = current.get(id);
    if (!platform || !platform.qr.ready || platform.qr.version !== version) {
      state.fetching.delete(id);
    }
  }
  for (const [id, entry] of [...state.qrErrors]) {
    const platform = current.get(id);
    if (!platform || platform.qr.version !== entry.version) {
      state.qrErrors.delete(id);
    }
  }
}

function renderLive() {
  const pill = $("livePill");
  if (!pill) return;
  pill.classList.toggle("is-ready", state.loaded && !state.error);
  pill.classList.toggle("is-error", Boolean(state.error));
  pill.classList.toggle("is-checking", state.checking && !state.loaded);
  if (state.error) {
    setText("liveText", "连接断开，稍后重试");
  } else if (state.loaded) {
    setText("liveText", "每 2 秒自动检查");
  } else {
    setText("liveText", "正在读取最新状态");
  }
}

function renderError() {
  const banner = $("errorBanner");
  if (!banner) return;
  banner.hidden = !state.error;
  setText("errorText", state.error ? `读取失败：${state.error}` : "");
}

function renderMetrics(platforms, selected) {
  setText("metricPlatforms", `${platforms.length} 个`);
  setText(
    "metricPlatformsNote",
    platforms.length > 1 ? "有多个平台可切换" : "已启用",
  );

  const current = qrState(selected);
  const qrValue = $("metricQr");
  setText("metricQr", current.label);
  qrValue?.classList.toggle("is-ok", current.tone === "ok");
  qrValue?.classList.toggle("is-warn", current.tone === "warn");

  if (current.key === "fresh" || current.key === "stale") {
    setText("metricQrNote", `平台 ${selected.id} · ${shortAge(selected.qr.ageSeconds)}`);
  } else if (current.key === "missing") {
    setText("metricQrNote", "可能已经登录，或还没生成");
  } else if (current.key === "preparing") {
    setText("metricQrNote", "适配器正在生成");
  } else if (current.key === "error") {
    setText("metricQrNote", current.message || selected.qr.error || "读取失败");
  } else {
    setText("metricQrNote", `平台 ${selected.id}`);
  }

  const autoValue = $("metricAuto");
  setText("metricAuto", selected.autoLogin ? "已开启" : "已关闭");
  autoValue?.classList.toggle("is-ok", selected.autoLogin);
  autoValue?.classList.toggle("is-warn", !selected.autoLogin);
}

function renderTabs() {
  const wrap = $("platformTabs");
  if (!wrap) return;
  const platforms = state.platforms;
  if (platforms.length <= 1) {
    wrap.replaceChildren();
    wrap.hidden = true;
    state.tabButtons.clear();
    return;
  }

  const ids = platforms.map((platform) => platform.id);
  const previousIds = [...state.tabButtons.keys()];
  if (ids.join("\u0000") !== previousIds.join("\u0000")) {
    wrap.replaceChildren();
    state.tabButtons.clear();
    for (const platform of platforms) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "platform-tab";
      button.setAttribute("role", "tab");

      const dot = document.createElement("span");
      dot.className = "status-dot";
      const label = document.createElement("span");
      label.textContent = `平台 ${platform.id}`;
      button.append(dot, label);

      button.addEventListener("click", () => {
        if (state.selected === platform.id) return;
        state.selected = platform.id;
        render();
        const current = selectedPlatform();
        if (current) refreshQr(current);
      });

      wrap.append(button);
      state.tabButtons.set(platform.id, { button, dot });
    }
  }

  for (const platform of platforms) {
    const entry = state.tabButtons.get(platform.id);
    if (!entry) continue;
    const status = qrState(platform);
    const active = platform.id === state.selected;
    entry.button.classList.toggle("is-active", active);
    entry.button.setAttribute("aria-selected", String(active));
    entry.button.setAttribute("aria-label", `平台 ${platform.id}，${status.label}`);
    entry.button.title = status.label;
    entry.dot.className = `status-dot ${toneClass(status.tone)}`.trim();
  }
  wrap.hidden = false;
}

function renderQr(platform) {
  const qr = platform.qr;
  const status = qrState(platform);
  const frame = $("qrFrame");
  const image = $("qrImage");
  const placeholder = $("qrPlaceholder");
  const mark = $("qrPlaceholderMark");
  const spinner = $("qrSpinner");
  const mask = $("qrMask");
  const cached = state.qrCache.get(platform.id);
  const hasImage = Boolean(qr.ready && cached && cached.version === qr.version);
  const fetching = state.fetching.get(platform.id) === qr.version;
  const fetchError = state.qrErrors.get(platform.id);
  const error =
    fetchError && fetchError.version === qr.version ? fetchError.message : "";

  frame.classList.toggle("is-stale", Boolean(hasImage && qr.stale));

  if (hasImage) {
    if (
      image.dataset.platform !== platform.id ||
      image.dataset.version !== qr.version ||
      image.dataset.source !== "cache"
    ) {
      image.src = cached.dataUrl;
      image.dataset.platform = platform.id;
      image.dataset.version = qr.version;
      image.dataset.source = "cache";
    }
    image.hidden = false;
    placeholder.hidden = true;
    mask.hidden = !qr.stale;
  } else {
    image.hidden = true;
    placeholder.hidden = false;
    mask.hidden = true;

    let title = "正在读取二维码";
    let text = "稍等一下";
    let loading = true;

    if (qr.error) {
      title = "二维码读取失败";
      text = qr.error;
      loading = false;
    } else if (error) {
      title = "二维码读取失败";
      text = error;
      loading = false;
    } else if (!qr.exists) {
      title = "暂时没有待扫的二维码";
      text = platform.autoLogin
        ? "可能已经登录，也可能新码还没生成。有新码会自动显示。"
        : "自动扫码登录关着，面板不会自己生成新码；需要扫码时再去微信平台配置里临时打开。";
      loading = false;
    } else if (!qr.ready) {
      title = "二维码正在生成";
      text = "稍等一下，生成好后会自动出现。";
      loading = true;
    } else if (fetching) {
      title = "正在读取二维码";
      text = "适配器刚换了新码。";
      loading = true;
    } else {
      title = "二维码已生成";
      text = "马上读取。";
      loading = true;
    }

    setText("qrPlaceholderTitle", title);
    setText("qrPlaceholderText", text);
    if (spinner) spinner.hidden = !loading;
    if (mark) mark.toggleAttribute("hidden", Boolean(loading));
  }

  const dot = $("qrStatusDot");
  if (dot) dot.className = `status-dot ${toneClass(status.tone)}`.trim();

  let age = "等待新码";
  let note = "适配器换码后这里会自动更新";
  if (status.key === "fresh") {
    age = ageText(qr.ageSeconds);
  } else if (status.key === "stale") {
    age = ageText(qr.ageSeconds);
    note =
      state.maxQrAge > 0
        ? `已经超过 ${state.maxQrAge} 秒，等适配器换新码`
        : "适配器换码后这里会自动更新";
  } else if (status.key === "missing") {
    note = platform.autoLogin
      ? "可能已经登录，有新码会自动出现"
      : "自动扫码登录是关着的";
  } else if (status.key === "preparing") {
    age = "正在生成";
    note = "生成好后会自动出现";
  } else if (status.key === "error") {
    age = "读取失败";
    note = status.message || qr.error || "稍后再试";
  }

  setText("qrAge", age);
  setText("qrNote", note);
}

function renderDetails(platform) {
  const dl = $("details");
  if (!dl) return;
  const qr = platform.qr;
  const status = qrState(platform);
  const rows = [
    ["平台 ID", platform.id, { mono: true }],
    ["二维码状态", status.label, { tone: status.tone }],
    [
      "二维码生成",
      qr.ready ? ageText(qr.ageSeconds) : "—",
      {},
    ],
    ["二维码大小", qr.ready ? formatBytes(qr.size) : "—", {}],
    [
      "自动扫码登录",
      platform.autoLogin ? "已开启" : "已关闭",
      { tone: platform.autoLogin ? "ok" : "warn" },
    ],
    [
      "过期阈值",
      state.maxQrAge > 0 ? `${state.maxQrAge} 秒` : "不检查",
      {},
    ],
    ["最近检查", formatClock(state.lastOkAt), {}],
  ];

  dl.replaceChildren();
  for (const [label, value, options] of rows) {
    const row = document.createElement("div");
    row.className = "detail-row";
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value;
    const tone = options.tone;
    if (tone && tone !== "muted") dd.classList.add(toneClass(tone));
    if (options.mono) dd.classList.add("is-mono");
    row.append(dt, dd);
    dl.append(row);
  }
}

function renderNotice(platform) {
  const card = $("noticeCard");
  if (!card) return;
  const qr = platform.qr;
  const status = qrState(platform);
  let title = "";
  let text = "";
  let warn = false;

  if (!platform.autoLogin) {
    title = "自动扫码登录没有开";
    warn = true;
    if (status.key === "stale") {
      text =
        "这张码可能已经过期，而且自动扫码登录关着，适配器不会自动换新码。" +
        "需要重新扫码时，去 AstrBot 的微信平台配置里临时打开，扫完再关掉。";
    } else {
      text =
        "微信平台设置里的「自动扫码登录」关着。面板只显示适配器生成的码，不会自己生成新码；" +
        "需要扫码时去微信平台配置里临时打开，扫完再关掉。";
    }
  } else if (status.key === "stale") {
    title = "这张码可能已经过期";
    warn = true;
    text =
      "等 20 秒左右，适配器换新码后这里会自动替换。" +
      "也可以点「立即刷新」再检查一次。";
  } else if (status.key === "missing") {
    title = "现在没有待扫的码";
    text = "可能已经登录，也可能适配器还没生成新码。有码了会自动显示。";
  } else if (status.key === "preparing") {
    title = "二维码正在生成";
    text = "稍等一下，这里会自动刷新。";
  } else if (status.key === "error") {
    title = "读取二维码失败";
    text = status.message || qr.error || "稍后再试。";
    warn = true;
  }

  if (!title) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  card.classList.toggle("is-warn", warn);
  setText("noticeTitle", title);
  setText("noticeText", text);
}

function render() {
  renderLive();
  renderError();
  pruneCaches();

  const platforms = state.platforms;
  if (!platforms.length) {
    show("emptyState", Boolean(state.loaded) && !state.error);
    show("metrics", false);
    show("panelLayout", false);
    return;
  }

  const selected = selectedPlatform() || platforms[0];
  if (selected) state.selected = selected.id;

  show("emptyState", false);
  show("metrics", true);
  show("panelLayout", true);
  renderMetrics(platforms, selected);
  renderTabs();
  renderQr(selected);
  renderDetails(selected);
  renderNotice(selected);
}

function applyStatus(data) {
  const source = data && typeof data === "object" ? data : {};
  const rawPlatforms = Array.isArray(source.platforms) ? source.platforms : [];
  const seen = new Set();
  const platforms = [];
  for (const raw of rawPlatforms) {
    const platform = normalizePlatform(raw);
    if (!platform.id || seen.has(platform.id)) continue;
    seen.add(platform.id);
    platforms.push(platform);
  }

  state.maxQrAge = Math.max(0, Number(source.maxQrAge) || 0);
  state.platforms = platforms;

  if (!platforms.some((platform) => platform.id === state.selected)) {
    const fresh = platforms.find(
      (platform) => platform.qr.ready && !platform.qr.stale,
    );
    const ready = platforms.find((platform) => platform.qr.ready);
    state.selected = (fresh || ready || platforms[0] || {}).id || "";
  }
  pruneCaches();
}

async function refreshQr(platform) {
  if (!platform || !bridge || typeof bridge.apiGet !== "function") return;
  const qr = platform.qr;
  if (!qr.ready) return;

  const cached = state.qrCache.get(platform.id);
  if (cached && cached.version === qr.version) return;
  if (state.fetching.get(platform.id) === qr.version) return;

  state.fetching.set(platform.id, qr.version);
  state.qrErrors.delete(platform.id);
  render();

  try {
    const data = await bridge.apiGet("page/qr", { platform: platform.id });
    const contentType = String(data?.contentType || "image/png");
    const base64 = String(data?.base64 || "");
    if (!base64) throw new Error("面板没有返回二维码图片");
    state.qrCache.set(platform.id, {
      version: String(data?.version || qr.version),
      dataUrl: `data:${contentType};base64,${base64}`,
    });
  } catch (error) {
    state.qrErrors.set(platform.id, {
      version: qr.version,
      message: describeError(error),
    });
  } finally {
    if (state.fetching.get(platform.id) === qr.version) {
      state.fetching.delete(platform.id);
    }
    render();
  }
}

function setRefreshBusy(busy) {
  const button = $("refreshBtn");
  if (!button) return;
  button.disabled = busy;
  button.classList.toggle("is-busy", busy);
}

function flashRefreshLabel(text) {
  const label = $("refreshLabel");
  if (!label) return;
  if (refreshFlashTimer) window.clearTimeout(refreshFlashTimer);
  label.textContent = text;
  refreshFlashTimer = window.setTimeout(() => {
    label.textContent = "立即刷新";
  }, 1500);
}

async function pollStatus(force = false) {
  if (state.checking) return false;
  if (!force && document.hidden) return false;
  if (!bridge || typeof bridge.apiGet !== "function") {
    state.error =
      "当前页面没有连上 AstrBot 面板接口。请确认 AstrBot 版本在 4.29 以上，并且插件已启用。";
    render();
    return false;
  }

  state.checking = true;
  setRefreshBusy(true);
  renderLive();

  try {
    const data = await bridge.apiGet("page/status");
    state.error = "";
    state.loaded = true;
    state.lastOkAt = Date.now();
    applyStatus(data);
    render();
    await refreshQr(selectedPlatform());
    return true;
  } catch (error) {
    state.error = describeError(error);
    render();
    return false;
  } finally {
    state.checking = false;
    setRefreshBusy(false);
    render();
  }
}

function bindEvents() {
  const refresh = $("refreshBtn");
  refresh?.addEventListener("click", async () => {
    if (state.checking) return;
    const ok = await pollStatus(true);
    flashRefreshLabel(ok ? "已刷新" : "刷新失败");
  });

  $("errorRetry")?.addEventListener("click", () => {
    if (!state.checking) pollStatus(true);
  });

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) pollStatus(true);
  });
}

async function init() {
  bindEvents();
  if (!bridge || typeof bridge.apiGet !== "function") {
    state.error =
      "当前页面没有连上 AstrBot 面板接口。请确认 AstrBot 版本在 4.29 以上，并且插件已启用。";
    render();
    return;
  }

  try {
    await bridge.ready();
  } catch (error) {
    state.error = `面板初始化失败：${describeError(error)}`;
    render();
    return;
  }

  await pollStatus(true);
  window.setInterval(() => pollStatus(false), POLL_MS);
}

init();
