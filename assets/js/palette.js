/**
 * Accessible question palette component showing color-coded states,
 * descriptive aria-labels, and live legend counts.
 */
import { el } from "./utils.js";

const STATE_LABELS = {
  unvisited: "not visited",
  visited: "visited, not answered",
  answered: "answered",
  marked: "marked for review",
  "answered-marked": "answered and marked for review",
};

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

  const init = (order) => {
    buttons = order.map((qid, index) =>
      el("button", {
        type: "button",
        class: "palette-btn",
        dataset: { qid, index: String(index), state: "unvisited" },
        "aria-label": `Question ${index + 1}, not visited`,
        text: String(index + 1),
        onClick: () => onSelect(index),
      })
    );
    gridEl.replaceChildren(...buttons);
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

    const counts = {
      answered: 0,
      visited: 0,
      marked: 0,
      "answered-marked": 0,
      unvisited: 0,
    };

    order.forEach((qid, index) => {
      const btn = buttons[index];
      const hasAns = Boolean(answers[qid]);
      const isMarked = marked.has(qid);
      const isVisited = visited.has(qid) || index === currentIndex;

      let key = "unvisited";
      if (hasAns && isMarked) key = "answered-marked";
      else if (isMarked) key = "marked";
      else if (hasAns) key = "answered";
      else if (isVisited) key = "visited";

      counts[key] += 1;
      btn.dataset.state = key;
      if (index === currentIndex) {
        btn.setAttribute("aria-current", "true");
        btn.setAttribute("aria-label", `Question ${index + 1}, current, ${STATE_LABELS[key]}`);
      } else {
        btn.removeAttribute("aria-current");
        btn.setAttribute("aria-label", `Question ${index + 1}, ${STATE_LABELS[key]}`);
      }
    });

    const totalAnswered = counts.answered + counts["answered-marked"];
    if (summaryEl) {
      summaryEl.textContent = `${totalAnswered} of ${order.length} answered`;
    }

    if (legendEl) {
      const entries = [
        { cls: "answered", label: `Answered (${counts.answered})` },
        { cls: "visited", label: `Skipped (${counts.visited})` },
        { cls: "marked", label: `Marked (${counts.marked})` },
        { cls: "answered-marked", label: `Ans + Marked (${counts["answered-marked"]})` },
        { cls: "", label: `Not visited (${counts.unvisited})` },
      ];
      legendEl.replaceChildren(
        ...entries.map((item) =>
          el(
            "div",
            { class: "legend-item tnum" },
            el("span", { class: item.cls ? `legend-swatch ${item.cls}` : "legend-swatch", "aria-hidden": "true" }),
            el("span", { text: item.label })
          )
        )
      );
    }
  };

  return { init, update };
}
