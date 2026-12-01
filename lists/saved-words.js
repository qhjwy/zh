"use strict";

const PAGE_SIZE = 60;
const DAILY_TOKEN_COUNT = 17000;
const FREQUENCY_VOCABULARY_SIZE = 50000;
const EULER_MASCHERONI = 0.5772156649015329;
const supabaseClient = window.supabase?.createClient(
  document.body.dataset.supabaseUrl,
  document.body.dataset.supabaseKey
);
const userWordState = window.createUserWordState?.(supabaseClient);
window.bindKnownWordsExport?.(supabaseClient);
const {
  createKnownToggle: makeKnownToggle,
  createSavedToggle: makeSavedToggle,
  createCopyButton: makeCopyButton,
  createSentenceAction: makeSentenceAction,
  renderListPagination: renderSharedListPagination,
  fetchTextResource,
  fetchJsonResource,
  bindListSearch,
  bindLoginLink,
  createSelectionToolbar,
  bindSelectionModeToggle,
  updateAccountAvatar
} = window.vocabularyListUi;
const accountLink = document.querySelector("#hsk-account-link");
const accountConnection = document.querySelector("#account-connection");
const accountAvatar = document.querySelector("#account-avatar");
const accountIcon = accountLink?.querySelector("svg");
const statusElement = document.querySelector("#status");
const savedWordsElement = document.querySelector("#saved-words");
const searchInput = document.querySelector("#vocabulary-list-search");
const searchClearButton = document.querySelector("#vocabulary-list-search-clear");
const knownStatusFilter = document.querySelector("#known-status-filter");
const hskMembershipFilter = document.querySelector("#hsk-membership-filter");
const savedSort = document.querySelector("#saved-sort");
const pinyinToggle = document.querySelector("#pinyin-toggle");
const pagination = document.querySelector("#list-pagination");
const selectionModeToggle = document.querySelector("#selection-mode-toggle");
const {
  toolbar: selectionToolbar,
  count: selectionCount,
  copyWords: copySelectedWords,
  copyPrompts: copySelectedPrompts,
  status: selectionStatus
} = createSelectionToolbar();
let activeSession = null;
let authGeneration = 0;
let savedRows = [];
let wordsById = new Map();
let pinyinById = new Map();
let hskWordIds = null;
let listMetricsById = new Map();
const loadedMetricSorts = new Set();
const metricLoadPromises = new Map();
let hskWordIdsPromise = null;
const selectedWordIds = new Set();
const knownThisSession = new Set();
let selectionMode = false;
const initialPage = Number(new URLSearchParams(window.location.search).get("page"));
let currentPage = Number.isSafeInteger(initialPage) && initialPage > 0 ? initialPage : 1;

function setStatus(message, isError = false) {
  statusElement.textContent = message;
  statusElement.classList.toggle("error", isError);
}

function updateAccount(session, isError = false) {
  activeSession = session;
  accountLink?.classList.toggle("is-authenticated", Boolean(session));
  accountLink?.classList.toggle("has-auth-error", isError);
  accountLink?.setAttribute(
    "aria-label",
    session ? `Account: ${session.user.email}` : "登录"
  );
  accountLink?.setAttribute(
    "title",
    isError ? "Connection unavailable" : session ? `Signed in as ${session.user.email}` : "登录"
  );
  if (accountConnection) accountConnection.textContent = session ? "" : "登录";
  updateAccountAvatar({
    avatar: accountAvatar,
    icon: accountIcon,
    isSignedIn: Boolean(session),
    imageUrl: document.body.dataset.profileImage
  });
}

function parseWordMapping(csv) {
  const words = new Map();
  const pinyin = new Map();
  let row = [];
  let field = "";
  let inQuotes = false;

  function finishRow() {
    const [rawId, word, rawPinyin] = row;
    const wId = String(rawId ?? "").replace(/^\uFEFF/, "");
    if (wId && wId !== "w_id" && word) {
      words.set(wId, word);
      pinyin.set(wId, String(rawPinyin ?? ""));
    }
    row = [];
  }

  for (let index = 0; index < csv.length; index += 1) {
    const character = csv[index];
    if (inQuotes) {
      if (character === '"') {
        if (csv[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += character;
      }
    } else if (character === '"' && field.length === 0) {
      inQuotes = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      row.push(field);
      field = "";
      finishRow();
      if (character === "\r" && csv[index + 1] === "\n") index += 1;
    } else {
      field += character;
    }
  }

  if (inQuotes) throw new Error("The word mapping CSV contains an unclosed quoted field.");
  if (field || row.length) {
    row.push(field);
    finishRow();
  }
  if (!words.size) throw new Error("The word mapping CSV contains no word records.");
  return { words, pinyin };
}

async function loadSavedRows(session) {
  const rows = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await supabaseClient
      .from("user_word_state")
      .select("w_id,updated_at")
      .eq("user_id", session.user.id)
      .eq("saved", true)
      .order("updated_at", { ascending: false })
      .order("w_id", { ascending: true })
      .range(offset, offset + 499);
    if (error) throw error;
    if (!Array.isArray(data)) {
      throw new Error("Supabase returned an invalid saved-word response.");
    }
    rows.push(...data);
    if (data.length < 500) return rows;
  }
}

async function loadWordMapping() {
  const source = document.body.dataset.wordMappingSource;
  if (!source) throw new Error("The word mapping source is not configured.");
  return parseWordMapping(await fetchTextResource(source));
}

async function loadHskWordIds() {
  const source = document.body.dataset.hskSource;
  if (!source) throw new Error("The HSK source is not configured.");
  const records = await fetchJsonResource(source);
  if (!Array.isArray(records)) throw new Error("The HSK data format is invalid.");
  return new Set(records.map((record) => String(record.w_id ?? "")).filter(Boolean));
}

async function loadListMetrics(sort) {
  const sourceKey = sort === "frequency" ? "frequencySource" : "zimuSource";
  const source = document.body.dataset[sourceKey];
  if (!source) throw new Error(`The ${sort} data source is not configured.`);
  const records = await fetchJsonResource(source);
  if (!Array.isArray(records)) throw new Error(`The ${sort} data format is invalid.`);
  const metrics = new Map();
  for (const record of records) {
    const wordId = String(record.w_id ?? "");
    if (!wordId) continue;
    const current = metrics.get(wordId) ?? {};
    if (sort === "frequency") {
      const rank = Number(record.Frequency ?? record.frequency);
      if (Number.isFinite(rank) && rank >= 1) {
        const lambda = DAILY_TOKEN_COUNT
          / (rank * (Math.log(FREQUENCY_VOCABULARY_SIZE) + EULER_MASCHERONI));
        const probability = -Math.expm1(-lambda);
        current.frequencyProbability = Math.max(
          current.frequencyProbability ?? 0,
          probability
        );
        current.frequencyRank = Math.min(current.frequencyRank ?? Infinity, rank);
      }
    } else {
      const adjustedZipf = Number(record.AdjustedZipf ?? record.adjustedZipf);
      if (Number.isFinite(adjustedZipf)) current.zimuAdjustedZipf = adjustedZipf;
    }
    metrics.set(wordId, current);
  }
  return metrics;
}

async function ensureListMetrics(sort) {
  if (sort === "date" || loadedMetricSorts.has(sort)) return;
  if (!metricLoadPromises.has(sort)) {
    metricLoadPromises.set(sort, loadListMetrics(sort).then((metrics) => {
      for (const [wordId, values] of metrics) {
        const merged = listMetricsById.get(wordId) ?? {};
        Object.assign(merged, values);
        listMetricsById.set(wordId, merged);
      }
      loadedMetricSorts.add(sort);
    }).catch((error) => {
      metricLoadPromises.delete(sort);
      throw error;
    }));
  }
  await metricLoadPromises.get(sort);
}

async function ensureHskWordIds() {
  if (hskWordIds) return;
  if (!hskWordIdsPromise) {
    hskWordIdsPromise = loadHskWordIds().then((wordIds) => {
      hskWordIds = wordIds;
    }).catch((error) => {
      hskWordIdsPromise = null;
      throw error;
    });
  }
  await hskWordIdsPromise;
}

function getDisplayPinyin(wordId) {
  const normalized = pinyinById.get(wordId) ?? "";
  const syllables = normalized.match(/\d+[a-züv]+[1-5]?|[a-züv]+[1-5]?/gi);
  return syllables?.length ? window.convertPinyin(syllables.join(" ")) : normalized;
}

function getPageUrl(pageNumber) {
  const url = new URL(window.location.href);
  if (pageNumber === 1) {
    url.searchParams.delete("page");
  } else {
    url.searchParams.set("page", String(pageNumber));
  }
  return `${url.pathname}${url.search}${url.hash}`;
}

function writePageUrl(method = "replaceState") {
  window.history[method](null, "", getPageUrl(currentPage));
}

function getDaysSinceSaved(timestamp, now = new Date()) {
  const savedDate = new Date(timestamp);
  if (!Number.isFinite(savedDate.getTime())) return null;
  const savedDay = Date.UTC(savedDate.getFullYear(), savedDate.getMonth(), savedDate.getDate());
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.max(0, Math.floor((today - savedDay) / 86400000));
}

function compareSavedDate(first, second) {
  const firstTime = Date.parse(first.updated_at);
  const secondTime = Date.parse(second.updated_at);
  if (!Number.isFinite(firstTime)) return Number.isFinite(secondTime) ? 1 : 0;
  if (!Number.isFinite(secondTime)) return -1;
  return secondTime - firstTime;
}

function compareRanks(firstRank, secondRank, firstRow, secondRow) {
  if (firstRank === undefined) return secondRank === undefined ? compareSavedDate(firstRow, secondRow) : 1;
  if (secondRank === undefined) return -1;
  return firstRank - secondRank || compareSavedDate(firstRow, secondRow);
}

function compareScoresDescending(firstScore, secondScore, firstRow, secondRow) {
  if (firstScore === undefined) return secondScore === undefined ? compareSavedDate(firstRow, secondRow) : 1;
  if (secondScore === undefined) return -1;
  return secondScore - firstScore || compareSavedDate(firstRow, secondRow);
}

function renderSavedRows() {
  savedWordsElement.replaceChildren();
  const query = searchInput.value.trim().toLocaleLowerCase();
  const knownStatus = knownStatusFilter.value;
  const hskMembership = hskMembershipFilter.value;
  const matches = savedRows.filter((row) => {
    const word = wordsById.get(row.w_id) ?? row.w_id;
    const pinyin = getDisplayPinyin(row.w_id);
    const known = userWordState.get(row.w_id).known;
    if (knownStatus === "known" && !known) return false;
    if (
      knownStatus === "unknown"
      && known
      && !knownThisSession.has(row.w_id)
    ) return false;
    if (hskMembership === "only" && !hskWordIds?.has(row.w_id)) return false;
    if (hskMembership === "hide" && hskWordIds?.has(row.w_id)) return false;
    return !query
      || word.toLocaleLowerCase().includes(query)
      || pinyin.toLocaleLowerCase().includes(query);
  });
  matches.sort((first, second) => {
    if (savedSort.value === "frequency") {
      return compareRanks(
        listMetricsById.get(first.w_id)?.frequencyRank,
        listMetricsById.get(second.w_id)?.frequencyRank,
        first,
        second
      );
    }
    if (savedSort.value === "zimu") {
      return compareScoresDescending(
        listMetricsById.get(first.w_id)?.zimuAdjustedZipf,
        listMetricsById.get(second.w_id)?.zimuAdjustedZipf,
        first,
        second
      );
    }
    return compareSavedDate(first, second);
  });
  const pageCount = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
  currentPage = Math.min(currentPage, pageCount);
  writePageUrl();
  const start = (currentPage - 1) * PAGE_SIZE;
  const visibleRows = matches.slice(start, start + PAGE_SIZE);
  const fragment = document.createDocumentFragment();

  for (const row of visibleRows) {
    const wordId = row.w_id;
    const word = wordsById.get(wordId) ?? wordId;
    const entry = document.createElement("article");
    entry.className = `entry saved-word-entry${selectedWordIds.has(row.w_id) ? " is-selected" : ""}`;

    const heading = document.createElement("div");
    heading.className = "vocabulary-entry-heading";
    const selectionIndicator = document.createElement("button");
    selectionIndicator.className = "selection-indicator";
    selectionIndicator.type = "button";
    selectionIndicator.textContent = selectedWordIds.has(row.w_id) ? "✓" : "";
    selectionIndicator.setAttribute("aria-pressed", String(selectedWordIds.has(row.w_id)));
    selectionIndicator.setAttribute(
      "aria-label",
      `${selectedWordIds.has(row.w_id) ? "取消选择" : "选择"}${wordsById.get(row.w_id) ?? row.w_id}`
    );
    selectionIndicator.addEventListener("click", () => {
      if (selectedWordIds.has(row.w_id)) selectedWordIds.delete(row.w_id);
      else selectedWordIds.add(row.w_id);
      updateSelectionToolbar();
      renderSavedRows();
    });
    const wordElement = document.createElement("span");
    wordElement.className = "word";
    wordElement.textContent = word;
    heading.append(selectionIndicator, wordElement);
    const pinyin = getDisplayPinyin(wordId);
    if (pinyin) {
      const pinyinElement = document.createElement("span");
      pinyinElement.className = "pinyin vocabulary-pinyin";
      pinyinElement.textContent = `[${pinyin}]`;
      heading.append(pinyinElement);
    }
    entry.append(heading);

    const metrics = listMetricsById.get(wordId);
    const metadata = document.createElement("div");
    metadata.className = "saved-word-metadata";
    if (metrics) {
      const metricTags = document.createElement("div");
      metricTags.className = "frequency-entry-tags";
      if (metrics.frequencyProbability !== undefined) {
        const frequencyTag = document.createElement("span");
        frequencyTag.className = "hsk-level frequency-rank";
        frequencyTag.title = "Estimated chance of use at least once in a day based on the frequency-list rank.";
        frequencyTag.textContent = `词频 ${Math.round(metrics.frequencyProbability * 100)}%`;
        metricTags.append(frequencyTag);
      }
      if (metrics.zimuAdjustedZipf !== undefined) {
        const zimuTag = document.createElement("span");
        zimuTag.className = "hsk-level frequency-rank";
        zimuTag.title = "Adjusted Zipf score listed in the 字幕 list.";
        zimuTag.textContent = `字幕 ${metrics.zimuAdjustedZipf.toFixed(2)}`;
        metricTags.append(zimuTag);
      }
      if (metricTags.childElementCount) metadata.append(metricTags);
    }

    const savedTime = document.createElement("time");
    savedTime.className = "saved-word-time";
    const timestamp = new Date(row.updated_at);
    if (!Number.isFinite(timestamp.getTime())) {
      throw new Error(`Saved word ${wordId} has an invalid timestamp.`);
    }
    savedTime.dateTime = row.updated_at;
    const daysSinceSaved = getDaysSinceSaved(row.updated_at);
    savedTime.textContent = `${daysSinceSaved} day${daysSinceSaved === 1 ? "" : "s"}`;
    savedTime.setAttribute("aria-label", `Saved ${daysSinceSaved} day${daysSinceSaved === 1 ? "" : "s"} ago`);
    metadata.append(savedTime);
    entry.append(metadata);

    const actions = document.createElement("div");
    actions.className = "entry-actions";

    actions.append(makeCopyButton(word));
    const sentenceAction = makeSentenceAction(word, supabaseClient);
    actions.append(sentenceAction.button);
    const divider = document.createElement("span");
    divider.className = "entry-actions-divider";
    divider.setAttribute("aria-hidden", "true");
    divider.textContent = "|";
    actions.append(divider);
    const knownToggle = makeKnownToggle({
      word,
      known: userWordState.get(wordId).known,
      disabled: !userWordState.ready || !activeSession,
      onToggle: () => updateWordFlag(row, "known")
    });
    actions.append(knownToggle);

    const savedToggle = makeSavedToggle({
      word,
      saved: true,
      disabled: !userWordState.ready || !activeSession,
      useIcon: true,
      onToggle: () => updateWordFlag(row, "saved")
    });
    actions.append(savedToggle);
    entry.append(actions, sentenceAction.helper);
    fragment.append(entry);
  }

  savedWordsElement.append(fragment);
  if (!savedRows.length) {
    setStatus(activeSession ? "You have no saved words yet." : "Sign in to see your saved words.");
  } else if (!matches.length) {
    setStatus("No saved words match these filters.");
  } else {
    setStatus(`${matches.length.toLocaleString()} saved word${matches.length === 1 ? "" : "s"}.`);
  }
  renderSharedListPagination(pagination, {
    currentPage,
    pageSize: PAGE_SIZE,
    total: matches.length,
    getPageUrl,
    onPageChange: (nextPage) => {
      currentPage = nextPage;
      writePageUrl("pushState");
      renderSavedRows();
    }
  });
}

function updateSelectionToolbar() {
  selectionToolbar.hidden = selectedWordIds.size === 0;
  document.body.classList.toggle("has-selection", selectedWordIds.size > 0);
  selectionCount.textContent = `已选 ${selectedWordIds.size} 个`;
  selectionStatus.textContent = "";
}

async function copySelected(makeText, successMessage) {
  const selected = savedRows
    .filter((row) => selectedWordIds.has(row.w_id))
    .map((row) => wordsById.get(row.w_id) ?? row.w_id);
  if (!selected.length) return;
  const copied = await window.vocabularyListUi.copyText(makeText(selected));
  selectionStatus.textContent = copied
    ? successMessage(selected.length)
    : "复制失败，请重试。";
}

copySelectedWords.addEventListener("click", () => {
  copySelected((words) => words.join("\n"), (count) => `已复制 ${count} 个词语`);
});
copySelectedPrompts.addEventListener("click", () => {
  copySelected(
    (words) => `「${words.join("、")}」中文解释：意思、3个例句+解释、常用吗、近义词或易混词。`,
    (count) => `已复制 ${count} 个词语的AI提示`
  );
});
bindSelectionModeToggle({
  toggle: selectionModeToggle,
  onChange: (active) => {
    selectionMode = active;
    if (!selectionMode) {
      selectedWordIds.clear();
      updateSelectionToolbar();
    }
    renderSavedRows();
  }
});

async function updateWordFlag(row, field) {
  if (!userWordState?.ready || !activeSession) return;
  const word = wordsById.get(row.w_id) ?? row.w_id;
  const nextValue = !userWordState.get(row.w_id)[field];
  const wasKnownThisSession = knownThisSession.has(row.w_id);
  if (field === "known") {
    if (nextValue) knownThisSession.add(row.w_id);
    else knownThisSession.delete(row.w_id);
  }
  try {
    await userWordState.toggle(row.w_id, field);
    if (field === "saved" && !nextValue) {
      savedRows = savedRows.filter((item) => item.w_id !== row.w_id);
      selectedWordIds.delete(row.w_id);
      updateSelectionToolbar();
    }
    renderSavedRows();
  } catch (error) {
    if (field === "known") {
      if (wasKnownThisSession) knownThisSession.add(row.w_id);
      else knownThisSession.delete(row.w_id);
    }
    renderSavedRows();
    const message = error instanceof Error ? error.message : String(error);
    setStatus(`Could not update ${word}: ${message}`, true);
  }
}

async function updateSession(session) {
  const generation = ++authGeneration;
  const previousUserId = activeSession?.user?.id ?? null;
  const nextUserId = session?.user?.id ?? null;
  if (previousUserId !== nextUserId) knownThisSession.clear();
  updateAccount(session);
  selectedWordIds.clear();
  updateSelectionToolbar();
  savedRows = [];
  listMetricsById = new Map();
  savedWordsElement.replaceChildren();
  pagination.replaceChildren();
  if (!session) {
    setStatus("Sign in to see your saved words.");
    return;
  }
  if (!userWordState) {
    setStatus("Word-state support failed to load. Reload the page and try again.", true);
    return;
  }

  setStatus("Loading your saved words…");
  try {
    const [, rows] = await Promise.all([
      userWordState.load(session),
      loadSavedRows(session)
    ]);
    if (generation !== authGeneration) return;
    savedRows = rows;
    if (savedRows.some((row) => !row.w_id || typeof row.updated_at !== "string")) {
      throw new Error("A saved-word row is missing a word ID or timestamp.");
    }
    if (savedRows.length) {
      const mapping = await loadWordMapping();
      wordsById = mapping.words;
      pinyinById = mapping.pinyin;
      if (hskMembershipFilter.value !== "all") await ensureHskWordIds();
    }
    if (generation !== authGeneration) return;
    renderSavedRows();
    if (savedRows.length) {
      void Promise.allSettled([
        ensureListMetrics("frequency"),
        ensureListMetrics("zimu")
      ]).then((results) => {
        if (generation !== authGeneration) return;
        renderSavedRows();
        const failed = results.find((result) => result.status === "rejected");
        if (failed?.status === "rejected") {
          const message = failed.reason instanceof Error
            ? failed.reason.message
            : String(failed.reason);
          setStatus(`Saved words loaded, but frequency details could not be loaded: ${message}`, true);
        }
      });
    }
  } catch (error) {
    if (generation !== authGeneration) return;
    const message = error instanceof Error ? error.message : String(error);
    updateAccount(session, true);
    setStatus(`Could not load your saved words: ${message}`, true);
  }
}

bindLoginLink(accountLink);

bindListSearch({
  input: searchInput,
  clearButton: searchClearButton,
  onChange: () => {
    currentPage = 1;
    renderSavedRows();
  }
});
knownStatusFilter.addEventListener("change", () => {
  currentPage = 1;
  renderSavedRows();
});
hskMembershipFilter.addEventListener("change", () => {
  const update = async () => {
    currentPage = 1;
    try {
      if (hskMembershipFilter.value !== "all") await ensureHskWordIds();
      renderSavedRows();
    } catch (error) {
      hskMembershipFilter.value = "all";
      renderSavedRows();
      const message = error instanceof Error ? error.message : String(error);
      setStatus(`Could not load HSK membership: ${message}`, true);
    }
  };
  update();
});
savedSort.addEventListener("change", () => {
  const update = async () => {
    currentPage = 1;
    try {
      await ensureListMetrics(savedSort.value);
      renderSavedRows();
    } catch (error) {
      savedSort.value = "date";
      renderSavedRows();
      const message = error instanceof Error ? error.message : String(error);
      setStatus(`Could not load sort data: ${message}`, true);
    }
  };
  update();
});
window.addEventListener("popstate", () => {
  const pageFromUrl = Number(new URLSearchParams(window.location.search).get("page"));
  currentPage = Number.isSafeInteger(pageFromUrl) && pageFromUrl > 0 ? pageFromUrl : 1;
  renderSavedRows();
});
pinyinToggle.addEventListener("change", () => {
  document.body.classList.toggle("hide-pinyin", !pinyinToggle.checked);
});
document.body.classList.toggle("hide-pinyin", !pinyinToggle.checked);

if (!supabaseClient) {
  updateAccount(null, true);
  setStatus("Supabase client failed to load. Check your connection and reload.", true);
} else {
  supabaseClient.auth.onAuthStateChange((_event, session) => {
    window.setTimeout(() => updateSession(session), 0);
  });
  supabaseClient.auth.getSession().then(({ data, error }) => {
    if (error) throw error;
    return updateSession(data.session);
  }).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    updateAccount(null, true);
    setStatus(`Could not check your account: ${message}`, true);
  });
}
