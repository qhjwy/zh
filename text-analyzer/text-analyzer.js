"use strict";

const HIDDEN_CEDICT_TAGS = new Set([
  "archaic",
  "dated",
  "latin_digit",
  "proper_noun",
  "regional",
  "variant"
]);
const ZIMU_CATEGORIES = Object.freeze({
  Essential: { className: "zipf-essential", label: "核心" },
  High: { className: "hsk4", label: "高频" },
  Common: { className: "hsk6", label: "常用" },
  Intermediate: { className: "hsk5", label: "中级" },
  Advanced: { className: "hsk1", label: "高级" },
  Rare: { className: "hsk7-9", label: "生僻" }
});
const ZIMU_CATEGORY_ORDER = Object.keys(ZIMU_CATEGORIES);
const JIEBA_MODULE_URL = "https://cdn.jsdelivr.net/npm/jieba-wasm@2.4.0/+esm";
const CUSTOM_STOPWORD_HINT_FREQUENCY = 1000;
const {
  fetchJsonResource,
  fetchTextResource,
  updateAccountAvatar,
  bindLoginLink
} = window.vocabularyListUi;
const textEditor = document.querySelector("#text-analyzer-editor");
const textInput = document.querySelector("#text-analyzer-text");
const filterPanel = document.querySelector("#text-analyzer-filter-panel");
const analyzeButton = document.querySelector("#text-analyzer-analyze");
const redoButton = document.querySelector("#text-analyzer-redo");
const filterToggleButton = document.querySelector("#text-analyzer-filter-toggle");
const zimuLegend = document.querySelector("#text-analyzer-zimu-legend");
const hskLegend = document.querySelector("#text-analyzer-hsk-legend");
const status = document.querySelector("#text-analyzer-status");
const results = document.querySelector("#text-analyzer-results");
const wordList = document.querySelector("#text-analyzer-word-list");
const wordRows = document.querySelector("#text-analyzer-word-rows");
const wordSortSelect = document.querySelector("#text-analyzer-word-sort");
const accountLink = document.querySelector("#hsk-account-link");
const accountConnection = document.querySelector("#account-connection");
const accountAvatar = document.querySelector("#account-avatar");
const accountIcon = accountLink.querySelector("svg");
const definitionPopover = document.createElement("div");
const supabaseClient = window.supabase?.createClient(
  document.body.dataset.supabaseUrl,
  document.body.dataset.supabaseKey
);
const userWordState = window.createUserWordState?.(supabaseClient);
window.bindKnownWordsExport?.(supabaseClient);
let jiebaTag = null;
let stopwords = new Set();
let wordIdsByWord = new Map();
let hskEntriesByWord = new Map();
let cedictEntriesByWord = new Map();
let segmentationWords = new Set();
let zimuRecordById = new Map();
let definitionsById = new Map();
let retainedWordListEntries = new Map();
let currentWordListWords = [];
let activeWord = null;
let activeSession = null;

function getSelectedFilterValue(name) {
  return document.querySelector(`input[name="${name}"]:checked`).value;
}

function updateColorLegend() {
  const colorMode = getSelectedFilterValue("color-mode");
  zimuLegend.hidden = colorMode !== "zimu";
  hskLegend.hidden = colorMode !== "hsk";
}

definitionPopover.className = "text-analyzer-definition-popover";
definitionPopover.setAttribute("role", "tooltip");
definitionPopover.hidden = true;
document.body.append(definitionPopover);
bindLoginLink(accountLink);

function setStatus(message, isError = false) {
  status.textContent = message;
  status.classList.toggle("error", isError);
  status.hidden = !message;
}

function addToListMap(map, key, value) {
  if (!key) return;
  const values = map.get(key) ?? [];
  values.push(value);
  map.set(key, values);
}

function addToSetMap(map, key, value) {
  if (!key || !value) return;
  const values = map.get(key) ?? new Set();
  values.add(value);
  map.set(key, values);
}

function getHskVariants(record) {
  const word = String(record.Word ?? record.word ?? "").trim();
  const originals = String(record.Original ?? "")
    .split(/[|｜]/)
    .map((variant) => variant.trim())
    .filter(Boolean);
  return [...new Set([word, ...originals].filter(Boolean))];
}

function parseStopwords(text) {
  return new Set(
    text.replace(/^\uFEFF/, "")
      .split(/\r?\n/)
      .map((word) => word.trim())
      .filter(Boolean)
  );
}

function hasVocabularyEntry(word) {
  return wordIdsByWord.has(word)
    || hskEntriesByWord.has(word)
    || cedictEntriesByWord.has(word);
}

function splitUnknownToken(word) {
  if (hasVocabularyEntry(word) || stopwords.has(word)) return [word];

  const characters = Array.from(word);
  if (characters.length < 2) return [word];

  const bestPaths = Array(characters.length + 1).fill(null);
  bestPaths[characters.length] = {
    segments: [],
    vocabularyCharacters: 0,
    hasMultiCharacterVocabulary: false
  };
  for (let start = characters.length - 1; start >= 0; start -= 1) {
    for (let end = start + 1; end <= characters.length; end += 1) {
      const segment = characters.slice(start, end).join("");
      const remaining = bestPaths[end];
      if (!segmentationWords.has(segment) || !remaining) continue;

      const vocabularyCharacters = remaining.vocabularyCharacters
        + (hasVocabularyEntry(segment) ? characters.slice(start, end).length : 0);
      const segments = [segment, ...remaining.segments];
      const hasMultiCharacterVocabulary = remaining.hasMultiCharacterVocabulary
        || (hasVocabularyEntry(segment) && end - start > 1);
      const current = bestPaths[start];
      if (
        !current
        || vocabularyCharacters > current.vocabularyCharacters
        || (vocabularyCharacters === current.vocabularyCharacters
          && segments.length < current.segments.length)
      ) {
        bestPaths[start] = {
          segments,
          vocabularyCharacters,
          hasMultiCharacterVocabulary
        };
      }
    }
  }

  const path = bestPaths[0];
  return path?.segments.length > 1
    && path.vocabularyCharacters > 0
    && path.hasMultiCharacterVocabulary
    ? path.segments
    : [word];
}

function buildCedictDefinitionsById(records) {
  const result = new Map();
  for (const record of records) {
    const wId = String(record.w_id ?? "");
    if (!wId) continue;
    const tags = JSON.parse(String(record.Tags ?? "[]"));
    if (tags.some((tag) => HIDDEN_CEDICT_TAGS.has(tag))) continue;
    const definitions = String(record.Definitions ?? "")
      .replace(/^\/|\/$/g, "")
      .split("/")
      .map((definition) => definition.trim())
      .filter((definition) => definition && !definition.startsWith("CL:"));
    const existing = result.get(wId) ?? [];
    for (const definition of definitions) {
      if (!existing.includes(definition)) existing.push(definition);
    }
    if (existing.length) result.set(wId, existing);
  }
  return result;
}

function buildWordIndices(hskRecords, cedictRecords, wordMapping) {
  const idsByWord = new Map();
  const hskByWord = new Map();
  const cedictByWord = new Map();

  for (const [wId, word] of wordMapping) {
    addToSetMap(idsByWord, word, wId);
  }
  definitionsById = buildCedictDefinitionsById(cedictRecords);

  for (const record of hskRecords) {
    const wId = String(record.w_id ?? "");
    const word = String(record.Word ?? record.word ?? "");
    if (!wId || !word) continue;
    const levelSource = String(record.hsk_level ?? record["HSK几"] ?? "");
    const levels = [...levelSource.matchAll(/\d+/g)].map((match) => Number(match[0]));
    const entry = {
      wId,
      pinyin: String(record.Pinyin ?? record.pinyin ?? ""),
      definitions: definitionsById.get(wId) ?? [],
      levels,
      get known() {
        return Boolean(userWordState?.get(wId).known);
      }
    };
    for (const variant of getHskVariants(record)) {
      addToListMap(hskByWord, variant, entry);
      addToSetMap(idsByWord, variant, wId);
    }
  }

  for (const record of cedictRecords) {
    const wId = String(record.w_id ?? "");
    const variants = [...new Set([
      String(record.Word ?? "").trim(),
      String(record.Traditional ?? "").trim()
    ].filter(Boolean))];
    for (const variant of variants) addToSetMap(idsByWord, variant, wId);

    const definitions = String(record.Definitions ?? "")
      .replace(/^\/|\/$/g, "")
      .split("/")
      .map((definition) => definition.trim())
      .filter(Boolean);
    if (!definitions.length) continue;
    const entry = {
      wId,
      pinyin: String(record.Pinyin ?? ""),
      definitions
    };
    for (const variant of variants) addToListMap(cedictByWord, variant, entry);
  }

  return {
    wordIdsByWord: idsByWord,
    hskEntriesByWord: hskByWord,
    cedictEntriesByWord: cedictByWord
  };
}

function buildZimuIndex(records) {
  const recordsById = new Map();
  for (const record of records) {
    const wId = String(record.w_id ?? "");
    const category = String(record.Category ?? "");
    const score = Number(record.AdjustedZipf);
    if (!wId || !Object.hasOwn(ZIMU_CATEGORIES, category) || !Number.isFinite(score)) {
      throw new Error("Zimu data contains a record with an invalid ID, category, or score.");
    }
    recordsById.set(wId, {
      wId,
      category,
      score,
      pinyin: String(record.Pinyin ?? "").trim()
    });
  }
  return recordsById;
}

function uniqueStrings(values) {
  return [...new Set(values.map(String).map((value) => value.trim()).filter(Boolean))];
}

function getWordDetails(word, hskEntries, unknownHskEntries, cedictEntries, wordIds) {
  const definitions = uniqueStrings([
    ...unknownHskEntries.flatMap((entry) => entry.definitions),
    ...cedictEntries.flatMap((entry) => entry.definitions),
    ...wordIds.flatMap((wId) => definitionsById.get(wId) ?? [])
  ]);
  const pinyin = uniqueStrings([
    ...cedictEntries.map((entry) => entry.pinyin),
    ...unknownHskEntries.map((entry) => entry.pinyin),
    ...hskEntries.map((entry) => entry.pinyin)
  ]);
  return { word, definitions, pinyin };
}

function appendAnalyzedWord(fragment, word, highlightedWords, appearanceOrder) {
  if (stopwords.has(word)) {
    fragment.append(document.createTextNode(word));
    return;
  }

  const hskEntries = hskEntriesByWord.get(word) ?? [];
  const cedictEntries = cedictEntriesByWord.get(word) ?? [];
  const wordIds = [...(wordIdsByWord.get(word) ?? [])];
  const unknownHskEntries = hskEntries.filter(
    (entry) => !entry.known && entry.levels.length > 0
  );
  const hasHskEntries = hskEntries.length > 0;
  const hasUnknownHskEntries = unknownHskEntries.length > 0;
  const hasKnownMappedEntry = wordIds.some((wId) => userWordState?.get(wId).known);
  const isKnown = hasHskEntries
    ? !hasUnknownHskEntries
    : hasKnownMappedEntry;
  const colorMode = getSelectedFilterValue("color-mode");
  const colorKnown = getSelectedFilterValue("known-color-mode") === "color";
  const zimuRecords = wordIds
    .map((wId) => zimuRecordById.get(wId))
    .filter(Boolean);
  const selectedZimuRecord = zimuRecords
    .sort((a, b) => (
      ZIMU_CATEGORY_ORDER.indexOf(a.category) - ZIMU_CATEGORY_ORDER.indexOf(b.category)
      || b.score - a.score
    ))[0];
  const zimuCategory = selectedZimuRecord?.category;
  if (
    isKnown && !colorKnown
    || !isKnown && !hasHskEntries && !wordIds.length && !cedictEntries.length
  ) {
    fragment.append(document.createTextNode(word));
    return;
  }

  const highlight = document.createElement("mark");
  const selectedColorClass = colorMode === "zimu"
    ? ZIMU_CATEGORIES[zimuCategory]?.className
    : hasHskEntries
      ? getHskLevelClass(isKnown ? hskEntries : unknownHskEntries)
      : "";
  if (selectedColorClass && (!isKnown || colorKnown)) {
    highlight.className = `text-analyzer-unknown-word ${selectedColorClass}`;
    if (colorMode === "zimu") {
      highlight.dataset.category = ZIMU_CATEGORIES[zimuCategory].label;
    }
  } else if (isKnown) {
    fragment.append(document.createTextNode(word));
    return;
  } else if (hasUnknownHskEntries) {
    highlight.className = `text-analyzer-unknown-word ${getHskLevelClass(unknownHskEntries)}`;
  } else {
    highlight.className = "text-analyzer-unknown-word";
  }
  highlight.textContent = word;
  highlight.setAttribute("aria-expanded", "false");
  const categoryLabel = highlight.dataset.category ? `，字幕${highlight.dataset.category}词` : "";
  highlight.setAttribute("aria-label", `${word}${categoryLabel}：点击查看释义`);
  highlight.setAttribute("role", "button");
  highlight.tabIndex = 0;
  if (wordIds.length === 1) highlight.dataset.wordId = wordIds[0];
  const details = getWordDetails(
    word,
    hskEntries,
    unknownHskEntries,
    cedictEntries,
    wordIds
  );
  const existingWord = highlightedWords.get(word);
  highlightedWords.set(word, {
    ...details,
    appearanceOrder: existingWord?.appearanceOrder ?? appearanceOrder,
    frequency: (existingWord?.frequency ?? 0) + 1,
    pinyin: uniqueStrings([
      ...details.pinyin,
      ...zimuRecords.map((record) => record.pinyin)
    ]),
    hskLevels: [...new Set(hskEntries.flatMap((entry) => entry.levels).map((level) => (
      `HSK${level >= 7 && level <= 9 ? "7-9" : level}`
    )))].sort((a, b) => Number(a.slice(3).split("-")[0]) - Number(b.slice(3).split("-")[0])),
    wId: selectedZimuRecord?.wId
      ?? unknownHskEntries[0]?.wId
      ?? hskEntries[0]?.wId
      ?? cedictEntries[0]?.wId
      ?? (wordIds.length === 1 ? wordIds[0] : null),
    zimuCategory,
    zimuScore: selectedZimuRecord?.score ?? null
  });
  const toggleDefinition = () => showDefinition(details, highlight);
  highlight.addEventListener("click", toggleDefinition);
  highlight.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggleDefinition();
    }
  });
  fragment.append(highlight);
}

function getHskLevelClass(entries) {
  const levels = entries.flatMap((entry) => entry.levels);
  if (!levels.length) return "";
  return levels.some((value) => value >= 7 && value <= 9)
    ? "7-9"
    : `hsk${Math.min(...levels)}`;
}

function appendAnalyzedParagraph(text, sourceOffset, fragment, highlightedWords) {
  const paragraph = document.createElement("p");
  paragraph.className = "text-analyzer-paragraph";
  const tokens = jiebaTag(text, true);
  if (!Array.isArray(tokens)) throw new Error("Jieba returned invalid token data.");

  let cursor = 0;
  for (const token of tokens) {
    const word = String(token.word ?? "");
    if (!word) continue;
    const start = text.indexOf(word, cursor);
    if (start < cursor) {
      throw new Error(`Could not align Jieba token "${word}" with the source text.`);
    }
    paragraph.append(document.createTextNode(text.slice(cursor, start)));
    const segments = splitUnknownToken(word);
    let segmentCursor = start;
    for (const segment of segments) {
      appendAnalyzedWord(
        paragraph,
        segment,
        highlightedWords,
        sourceOffset + segmentCursor
      );
      segmentCursor += segment.length;
    }
    cursor = start + word.length;
  }
  paragraph.append(document.createTextNode(text.slice(cursor)));
  fragment.append(paragraph);
}

function analyzeText(text) {
  if (!jiebaTag) throw new Error("Jieba is not ready.");

  const fragment = document.createDocumentFragment();
  const highlightedWords = new Map();
  const parts = text.split(/(\r?\n+)/);
  let sourceOffset = 0;
  for (let index = 0; index < parts.length; index += 2) {
    const paragraph = parts[index];
    if (paragraph.trim()) {
      appendAnalyzedParagraph(paragraph, sourceOffset, fragment, highlightedWords);
    }
    sourceOffset += paragraph.length + (parts[index + 1]?.length ?? 0);
  }
  return { fragment, highlightedWords: [...highlightedWords.values()] };
}

function showDefinition(word, anchor) {
  if (activeWord) activeWord.setAttribute("aria-expanded", "false");
  if (activeWord === anchor && !definitionPopover.hidden) {
    definitionPopover.hidden = true;
    activeWord = null;
    return;
  }

  activeWord = anchor;
  anchor.setAttribute("aria-expanded", "true");
  definitionPopover.replaceChildren();
  if (word.pinyin.length) {
    const pinyin = document.createElement("span");
    pinyin.className = "pinyin";
    pinyin.textContent = `[${word.pinyin.map((value) => (
      window.convertPinyin(value.replace(/([1-5])(?=[a-züv:])/gi, "$1 "))
    )).join(" / ")}]`;
    definitionPopover.append(pinyin, " ");
  }
  const definitions = document.createElement("span");
  definitions.textContent = word.definitions.length
    ? word.definitions.join("；")
    : "暂无释义。";
  definitionPopover.append(definitions);
  definitionPopover.hidden = false;
  const bounds = anchor.getBoundingClientRect();
  const viewBounds = document.querySelector(".text-analyzer-view").getBoundingClientRect();
  definitionPopover.style.maxWidth = `${Math.max(0, Math.min(352, viewBounds.width - 16))}px`;
  const popoverBounds = definitionPopover.getBoundingClientRect();
  const minLeft = viewBounds.left + 8 + popoverBounds.width / 2;
  const maxLeft = viewBounds.right - 8 - popoverBounds.width / 2;
  const left = Math.min(Math.max(minLeft, bounds.left + bounds.width / 2), maxLeft);
  definitionPopover.style.left = `${left}px`;
  const showAbove = bounds.top - 8 >= popoverBounds.height + 8;
  const top = showAbove
    ? Math.min(bounds.top - 8, window.innerHeight - 8)
    : Math.min(Math.max(8, bounds.bottom + 8), window.innerHeight - popoverBounds.height - 8);
  definitionPopover.style.top = `${top}px`;
  definitionPopover.style.transform = showAbove
    ? "translate(-50%, -100%)"
    : "translate(-50%, 0)";
}

function closeDefinition() {
  if (!activeWord) return;
  activeWord.setAttribute("aria-expanded", "false");
  activeWord = null;
  definitionPopover.hidden = true;
}

function renderText() {
  const analysis = analyzeText(textInput.value);
  results.replaceChildren(analysis.fragment);
  const wordsForList = new Map(analysis.highlightedWords.map((word) => [word.word, word]));
  for (const [word, entry] of retainedWordListEntries) {
    if (!wordsForList.has(word)) wordsForList.set(word, entry);
  }
  currentWordListWords = [...wordsForList.values()];
  renderHighlightedWords(currentWordListWords);
}

function updateAnalyzeButtonState() {
  analyzeButton.disabled = !jiebaTag || !textInput.value.trim();
}

function sortHighlightedWords(words, sortMode) {
  return [...words].sort((a, b) => {
    const groupOrder = (word) => (
      !word.definitions.length ? 2 : word.zimuScore === null ? 1 : 0
    );
    const groupDifference = groupOrder(a) - groupOrder(b);
    if (groupDifference) return groupDifference;

    if (sortMode === "frequency") {
      return b.frequency - a.frequency
        || a.appearanceOrder - b.appearanceOrder
        || a.word.localeCompare(b.word, "zh");
    }
    if (sortMode === "appearance") {
      return a.appearanceOrder - b.appearanceOrder
        || a.word.localeCompare(b.word, "zh");
    }
    return (
      (b.zimuScore ?? -Infinity) - (a.zimuScore ?? -Infinity)
      || a.word.localeCompare(b.word, "zh")
    );
  });
}

function renderHighlightedWords(words) {
  const sortedWords = sortHighlightedWords(words, wordSortSelect.value);
  const groups = [
    { key: "scored", title: "有字幕分类", words: [] },
    { key: "unscored", title: "无字幕分类", words: [] },
    { key: "undefined", title: "暂无释义", words: [] }
  ];
  const expandedGroups = new Map(
    [...wordRows.querySelectorAll(".text-analyzer-word-group")].map((group) => [
      group.dataset.group,
      group.open
    ])
  );
  for (const word of sortedWords) {
    const group = !word.definitions.length
      ? groups[2]
      : word.zimuScore === null
        ? groups[1]
        : groups[0];
    group.words.push(word);
  }
  const fragment = document.createDocumentFragment();
  for (const group of groups) {
    if (!group.words.length) continue;

    const groupDetails = document.createElement("details");
    groupDetails.className = "text-analyzer-word-group";
    groupDetails.dataset.group = group.key;
    groupDetails.open = expandedGroups.get(group.key) ?? true;
    const groupSummary = document.createElement("summary");
    const groupLabel = document.createElement("span");
    groupLabel.textContent = group.title;
    groupSummary.append(groupLabel);
    groupDetails.append(groupSummary);

    const groupRows = document.createElement("div");
    for (const word of group.words) {
      const entry = document.createElement("article");
      entry.className = "entry";
      const heading = document.createElement("div");
      heading.className = "dictionary-entry-heading";

      const wordLabel = document.createElement("span");
      wordLabel.className = "word";
      wordLabel.textContent = word.word;
      heading.append(wordLabel, " ");

      if (word.pinyin.length) {
        const pinyin = document.createElement("span");
        pinyin.className = "pinyin";
        pinyin.textContent = `[${word.pinyin.map((value) => (
          window.convertPinyin(value.replace(/([1-5])(?=[a-züv:])/gi, "$1 "))
        )).join(" / ")}]`;
        heading.append(pinyin);
      }

      if (word.zimuScore !== null) {
        const score = document.createElement("span");
        score.className = `hsk-level ${ZIMU_CATEGORIES[word.zimuCategory].className}`;
        score.textContent = `${word.zimuScore.toFixed(2)} · ${ZIMU_CATEGORIES[word.zimuCategory].label}`;
        heading.append(score);
      }
      for (const level of word.hskLevels) {
        const badge = document.createElement("span");
        badge.className = `hsk-level ${level.toLowerCase()}`;
        badge.textContent = level;
        heading.append(badge);
      }
      if (word.wId) {
        const state = userWordState?.get(word.wId) ?? { known: false, saved: false };
        const disabled = !supabaseClient || !activeSession || !userWordState?.ready;
        const actions = document.createElement("div");
        actions.className = "dictionary-entry-actions";
        let knownToggle;
        knownToggle = window.vocabularyListUi.createKnownToggle({
          word: word.word,
          known: state.known,
          disabled,
          onToggle: () => toggleWordFlag(word, "known", knownToggle)
        });
        const savedToggle = window.vocabularyListUi.createSavedToggle({
          word: word.word,
          saved: state.saved,
          disabled,
          useIcon: true,
          onToggle: () => toggleWordFlag(word, "saved", savedToggle)
        });
        savedToggle.classList.add("dictionary-save-button");
        actions.append(knownToggle, savedToggle);
        entry.append(actions);
      }
      entry.append(heading);

      const definitions = document.createElement("div");
      definitions.className = "defs";
      for (const definition of word.definitions.length ? word.definitions : ["暂无释义"]) {
        const chip = document.createElement("span");
        chip.textContent = definition;
        definitions.append(chip, " ");
      }
      entry.append(definitions);
      groupRows.append(entry);
    }
    groupDetails.append(groupRows);
    fragment.append(groupDetails);
  }
  wordRows.replaceChildren(fragment);
  wordList.hidden = sortedWords.length === 0;
}

async function toggleWordFlag(word, field, button) {
  if (
    !supabaseClient
    || !activeSession
    || !userWordState?.ready
    || !word.wId
    || button.disabled
  ) return;
  button.disabled = true;
  try {
    await userWordState.toggle(word.wId, field);
    if (field === "known") retainedWordListEntries.set(word.word, word);
    setStatus(field === "known"
      ? `${word.word} 已${userWordState.get(word.wId).known ? "标记为认识" : "取消认识标记"}。`
      : `${word.word} 已${userWordState.get(word.wId).saved ? "收藏" : "取消收藏"}。`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setStatus(`无法更新 ${word.word} 的状态：${message}`, true);
  }
  renderText();
}

textInput.addEventListener("input", updateAnalyzeButtonState);
analyzeButton.addEventListener("click", () => {
  try {
    renderText();
    setStatus("");
    textEditor.hidden = true;
    filterPanel.hidden = true;
    redoButton.hidden = false;
    filterToggleButton.hidden = false;
    filterToggleButton.textContent = "显示筛选";
    filterToggleButton.setAttribute("aria-expanded", "false");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setStatus(`无法分析文本：${message}`, true);
  }
});
document.querySelectorAll(".text-analyzer-filters input[type='radio']").forEach((input) => {
  input.addEventListener("change", () => {
    if (input.name === "color-mode") updateColorLegend();
    if (textEditor.hidden) {
      try {
        renderText();
        setStatus("");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setStatus(`无法分析文本：${message}`, true);
      }
    }
  });
});
updateColorLegend();
wordSortSelect.addEventListener("change", () => {
  renderHighlightedWords(currentWordListWords);
});
filterToggleButton.addEventListener("click", () => {
  const showFilters = filterPanel.hidden;
  filterPanel.hidden = !showFilters;
  filterToggleButton.textContent = showFilters ? "隐藏筛选" : "显示筛选";
  filterToggleButton.setAttribute("aria-expanded", String(showFilters));
});
redoButton.addEventListener("click", () => {
  textEditor.hidden = false;
  filterPanel.hidden = true;
  results.replaceChildren();
  wordRows.replaceChildren();
  wordList.hidden = true;
  retainedWordListEntries.clear();
  currentWordListWords = [];
  filterToggleButton.hidden = true;
  filterToggleButton.textContent = "显示筛选";
  filterToggleButton.setAttribute("aria-expanded", "false");
  redoButton.hidden = true;
  textInput.focus();
});
document.addEventListener("click", (event) => {
  if (
    activeWord
    && event.target !== activeWord
    && !definitionPopover.contains(event.target)
  ) closeDefinition();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeDefinition();
});
window.addEventListener("scroll", closeDefinition, true);
window.addEventListener("resize", closeDefinition);

async function updateAuthSession(session) {
  activeSession = session;
  const isSignedIn = Boolean(session);
  accountConnection.textContent = isSignedIn ? "" : "登录";
  accountLink.classList.toggle("is-authenticated", isSignedIn);
  accountLink.title = isSignedIn ? `Signed in as ${session.user.email}` : "登录";
  accountLink.setAttribute("aria-label", isSignedIn ? `Account: ${session.user.email}` : "登录");
  updateAccountAvatar({
    avatar: accountAvatar,
    icon: accountIcon,
    isSignedIn,
    imageUrl: document.body.dataset.profileImage
  });
  if (!userWordState) return;
  try {
    await userWordState.load(session);
    if (!textEditor.hidden) return;
    renderText();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setStatus(`无法加载已认识词语状态：${message}`, true);
  }
}

async function startTextAnalyzer() {
  try {
    const [hskRecords, zimuRecords, cedictRecords, mappingCsv, baseStopwords, customStopwords, jieba] =
      await Promise.all([
        fetchJsonResource(document.body.dataset.hskSource),
        fetchJsonResource(document.body.dataset.zimuSource),
        fetchJsonResource(document.body.dataset.cedictSource),
        fetchTextResource(document.body.dataset.wordMappingSource),
        fetchTextResource(document.body.dataset.stopwordsSource),
        fetchTextResource(document.body.dataset.customStopwordsSource),
        import(JIEBA_MODULE_URL)
      ]);
    if (!Array.isArray(hskRecords) || !Array.isArray(zimuRecords) || !Array.isArray(cedictRecords)) {
      throw new Error("HSK、字幕或 CEDICT 数据格式无效。");
    }
    if (typeof window.parseWordMappingCsv !== "function") {
      throw new Error("Word mapping CSV support failed to load.");
    }
    const wordMapping = window.parseWordMappingCsv(mappingCsv);
    if (!(wordMapping instanceof Map)) {
      throw new Error("Word mapping CSV data is invalid.");
    }
    if (typeof jieba.default !== "function" || typeof jieba.tag !== "function") {
      throw new Error("The Jieba browser module is invalid.");
    }
    if (typeof jieba.add_word !== "function") {
      throw new Error("The Jieba browser module does not support custom word hints.");
    }
    const customStopwordSet = parseStopwords(customStopwords);
    await jieba.default();
    for (const word of customStopwordSet) {
      jieba.add_word(word, CUSTOM_STOPWORD_HINT_FREQUENCY);
    }
    jiebaTag = jieba.tag;
    stopwords = new Set([
      ...parseStopwords(baseStopwords),
      ...customStopwordSet
    ]);
    ({
      wordIdsByWord,
      hskEntriesByWord,
      cedictEntriesByWord
    } = buildWordIndices(hskRecords, cedictRecords, wordMapping));
    zimuRecordById = buildZimuIndex(zimuRecords);
    segmentationWords = new Set([
      ...wordIdsByWord.keys(),
      ...hskEntriesByWord.keys(),
      ...cedictEntriesByWord.keys(),
      ...stopwords
    ]);

    if (!supabaseClient) {
      setStatus("无法连接账户服务；可以继续使用，但已认识词语状态不可用。", true);
    } else {
      supabaseClient.auth.onAuthStateChange((_event, session) => {
        window.setTimeout(() => updateAuthSession(session), 0);
      });
      try {
        const { data, error } = await supabaseClient.auth.getSession();
        if (error) throw error;
        await updateAuthSession(data.session);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        setStatus(`无法检查账户状态：${message}`, true);
      }
    }

    updateAnalyzeButtonState();
    if (!status.classList.contains("error")) {
      setStatus("");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    setStatus(`无法加载文本分析数据：${message}`, true);
  }
}

startTextAnalyzer();
