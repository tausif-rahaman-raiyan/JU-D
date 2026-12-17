/**
 * Accessible question palette component showing color-coded states,
 * descriptive aria-labels, live legend counts, and fast incremental updates
 * (for smooth scrolling across full-page exams without rebuilding the DOM).
 */
import { el } from "./utils.js";

const STATE_LABELS = {
  unvisited: "not visited",
  visited: "visited, not answered",
  answered: "answered",
  marked: "marked for review",
  "answered-marked": "answered and marked for review",
};

const LEGEND_DEFS = [
  { key: "answered", cls: "answered", prefix: "Answered" },
  { key: "visited", cls: "visited", prefix: "Skipped" },
  { key: "marked", cls: "marked", prefix: "Marked" },
  { key: "answered-marked", cls: "answered-marked", prefix: "Ans + Marked" },
  { key: "unvisited", cls: "", prefix: "Not visited" },
];

/**
 * @param {{
 *   gridEl: HTMLElement,
 *   legendEl: HTMLElement,
 *   summaryEl: HTMLElement,
 *   onSelect: (index: number) => void,
 * }} opts
 */
export function createQuestionPalette({ gridEl, legendEl, summaryEl, onSelect }) {
  /** @type {HTMLButtonElement[]} */
  let buttons = [];
  /** @type {string[]} */
  let stateKeys = [];
  /** @type {Record<string, HTMLSpanElement>} */
  let legendLabels = {};
  let currentIdx = -1;
  let lastSummary = "";

  const ensureLegend = () => {
    if (!legendEl || Object.keys(legendLabels).length) return;
    legendLabels = {};
    const frag = document.createDocumentFragment();
    for (const def of LEGEND_DEFS) {
      const labelSpan = el("span", { text: `${def.prefix} (0)` });
      legendLabels[def.key] = labelSpan;
      frag.append(
        el(
          "div",
          { class: "legend-item tnum" },
          el("span", {
            class: def.cls ? `legend-swatch ${def.cls}` : "legend-swatch",
            "aria-hidden": "true",
          }),
          labelSpan
        )
      );
    }
    legendEl.replaceChildren(frag);
  };

  const applyAriaLabel = (index, isCurrent) => {
    const btn = buttons[index];
    if (!btn) return;
    const key = stateKeys[index] || "unvisited";
    const next = isCurrent
      ? `Question ${index + 1}, current, ${STATE_LABELS[key]}`
      : `Question ${index + 1}, ${STATE_LABELS[key]}`;
    if (btn.getAttribute("aria-label") !== next) {
      btn.setAttribute("aria-label", next);
    }
  };

  const init = (order) => {
    buttons = [];
    stateKeys = [];
    currentIdx = -1;
    lastSummary = "";
    const frag = document.createDocumentFragment();
    order.forEach((qid, index) => {
      const btn = el("button", {
        type: "button",
        class: "palette-btn",
        dataset: { qid, index: String(index), state: "unvisited" },
        "aria-label": `Question ${index + 1}, not visited`,
        text: String(index + 1),
        onClick: () => onSelect(index),
      });
      buttons.push(btn);
      stateKeys.push("unvisited");
      frag.append(btn);
    });
    gridEl.replaceChildren(frag);
    legendLabels = {};
    ensureLegend();
  };

  /**
   * Moves the active ring between two palette buttons without re-scanning all items.
   * @param {number} nextIndex
   */
  const setCurrent = (nextIndex) => {
    if (nextIndex === currentIdx) return;
    if (currentIdx >= 0 && currentIdx < buttons.length) {
      buttons[currentIdx].removeAttribute("aria-current");
      applyAriaLabel(currentIdx, false);
    }
    if (nextIndex >= 0 && nextIndex < buttons.length) {
      buttons[nextIndex].setAttribute("aria-current", "true");
      applyAriaLabel(nextIndex, true);
      currentIdx = nextIndex;
    } else {
      currentIdx = -1;
    }
  };

  /**
   * @param {{
   *   order: string[],
   *   currentIndex: number,
   *   answers: Record<string, string>,
   *   marked: Set<string>,
   *   visited: Set<string>,
   * }} state
   */
  const update = ({ order, currentIndex, answers, marked, visited }) => {
    if (buttons.length !== order.length) {
      init(order);
    }
    ensureLegend();

    const counts = {
      answered: 0,
      visited: 0,
      marked: 0,
      "answered-marked": 0,
      unvisited: 0,
    };

    for (let index = 0; index < order.length; index += 1) {
      const qid = order[index];
      const hasAns = Boolean(answers[qid]);
      const isMarked = marked.has(qid);
      const isVisited = visited.has(qid) || index === currentIndex;

      let key = "unvisited";
      if (hasAns && isMarked) key = "answered-marked";
      else if (isMarked) key = "marked";
      else if (hasAns) key = "answered";
      else if (isVisited) key = "visited";

      counts[key] += 1;
      const btn = buttons[index];
      const stateChanged = stateKeys[index] !== key;
      const isCur = index === currentIndex;
      const curChanged = isCur !== (index === currentIdx);

      if (stateChanged) {
        stateKeys[index] = key;
        btn.dataset.state = key;
      }
      if (curChanged) {
        if (isCur) btn.setAttribute("aria-current", "true");
        else btn.removeAttribute("aria-current");
      }
      if (stateChanged || curChanged) {
        applyAriaLabel(index, isCur);
      }
    }
    currentIdx = currentIndex;

    const totalAnswered = counts.answered + counts["answered-marked"];
    const summaryText = `${totalAnswered} of ${order.length} answered`;
    if (summaryEl && summaryText !== lastSummary) {
      summaryEl.textContent = summaryText;
      lastSummary = summaryText;
    }

    for (const def of LEGEND_DEFS) {
      const span = legendLabels[def.key];
      const text = `${def.prefix} (${counts[def.key]})`;
      if (span && span.textContent !== text) {
        span.textContent = text;
      }
    }
  };

  return { init, setCurrent, update };
}
