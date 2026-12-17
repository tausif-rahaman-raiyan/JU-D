/**
 * Validates question banks before saving to Firestore.
 * Supports uploaded/pasted JSON (array or { exam?, questions }) and manual editor rows.
 * Enforces 4 non-empty options A-D, valid answer, unique IDs, count checks, URL safety,
 * length limits, and reports duplicate question-text warnings.
 */
import { ID_PATTERN, LIMITS, OPTION_KEYS, SUBJECTS, sanitizeHttpUrl } from "./utils.js";

function normalizeWhitespace(str) {
  return String(str ?? "").trim().replace(/\s+/g, " ");
}

/**
 * Validates an array of raw question objects and returns normalized rows plus errors/warnings.
 * @param {unknown} input
 * @param {{ expectedCount?: number|null, defaultSubject?: string }} [opts]
 */
export function validateQuestions(input, opts = {}) {
  const { expectedCount = null, defaultSubject = "" } = opts;
  const errors = [];
  const warnings = [];
  const questions = [];

  if (!Array.isArray(input)) {
    return {
      valid: false,
      errors: ["Questions must be an array of question objects."],
      warnings,
      questions,
      validCount: 0,
      totalCount: 0,
    };
  }

  const totalCount = input.length;
  if (totalCount === 0) {
    return {
      valid: false,
      errors: ["Add at least 1 question before saving."],
      warnings,
      questions,
      validCount: 0,
      totalCount: 0,
    };
  }

  if (totalCount > LIMITS.MAX_QUESTIONS) {
    errors.push(`Maximum ${LIMITS.MAX_QUESTIONS} questions allowed per exam (found ${totalCount}).`);
  }

  if (expectedCount !== null && expectedCount !== undefined && Number(expectedCount) > 0) {
    const exp = Number(expectedCount);
    if (totalCount !== exp) {
      errors.push(`Question count mismatch: expected ${exp}, found ${totalCount}.`);
    }
  }

  const seenIds = new Map();
  const seenTexts = new Map();
  let validCount = 0;

  input.forEach((raw, idx) => {
    const num = idx + 1;
    const rowErrors = [];

    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push(`Question #${num}: must be an object.`);
      return;
    }

    const id = raw.id === null || raw.id === undefined ? "" : String(raw.id).trim();
    if (!id) {
      rowErrors.push(`Question #${num}: missing "id".`);
    } else if (id.length > LIMITS.MAX_ID || !ID_PATTERN.test(id)) {
      rowErrors.push(
        `Question #${num}: "id" ("${id.slice(0, 30)}") must use only letters, numbers, "_" or "-" (max ${LIMITS.MAX_ID} chars).`
      );
    } else if (seenIds.has(id)) {
      rowErrors.push(`Question #${num}: duplicate id "${id}" (already used at #${seenIds.get(id)}).`);
    } else {
      seenIds.set(id, num);
    }

    const qText = typeof raw.question === "string" ? raw.question.trim() : "";
    if (!qText) {
      rowErrors.push(`Question #${num}: question text cannot be empty.`);
    } else if (qText.length > LIMITS.MAX_QUESTION) {
      rowErrors.push(`Question #${num}: question text exceeds ${LIMITS.MAX_QUESTION} characters.`);
    } else {
      const fingerprint = normalizeWhitespace(qText).toLowerCase();
      if (seenTexts.has(fingerprint)) {
        warnings.push(`Question #${num}: possible duplicate of Question #${seenTexts.get(fingerprint)}.`);
      } else {
        seenTexts.set(fingerprint, num);
      }
    }

    const optsObj = raw.options;
    const normalizedOptions = { A: "", B: "", C: "", D: "" };
    if (!optsObj || typeof optsObj !== "object" || Array.isArray(optsObj)) {
      rowErrors.push(`Question #${num}: "options" must be an object with keys A, B, C, and D.`);
    } else {
      const extraKeys = Object.keys(optsObj).filter((k) => !OPTION_KEYS.includes(k));
      if (extraKeys.length) {
        warnings.push(`Question #${num}: ignoring extra option key(s) ${extraKeys.join(", ")}.`);
      }
      const seenOptText = new Set();
      let hasDupOpt = false;
      for (const key of OPTION_KEYS) {
        const val = typeof optsObj[key] === "string" ? optsObj[key].trim() : "";
        if (!val) {
          rowErrors.push(`Question #${num}: option ${key} cannot be empty.`);
        } else if (val.length > LIMITS.MAX_OPTION) {
          rowErrors.push(`Question #${num}: option ${key} exceeds ${LIMITS.MAX_OPTION} characters.`);
        } else {
          normalizedOptions[key] = val;
          const lower = normalizeWhitespace(val).toLowerCase();
          if (seenOptText.has(lower)) hasDupOpt = true;
          seenOptText.add(lower);
        }
      }
      if (hasDupOpt) {
        warnings.push(`Question #${num}: two or more options have identical text.`);
      }
    }

    const answer = typeof raw.answer === "string" ? raw.answer.trim().toUpperCase() : "";
    if (!OPTION_KEYS.includes(answer)) {
      rowErrors.push(`Question #${num}: "answer" must be one of A, B, C, or D.`);
    }

    let explanation = "";
    if (raw.explanation !== undefined && raw.explanation !== null) {
      if (typeof raw.explanation !== "string") {
        rowErrors.push(`Question #${num}: "explanation" must be a string.`);
      } else if (raw.explanation.trim().length > LIMITS.MAX_EXPLANATION) {
        rowErrors.push(`Question #${num}: explanation exceeds ${LIMITS.MAX_EXPLANATION} characters.`);
      } else {
        explanation = raw.explanation.trim();
      }
    }

    // Backward compatible: image may be null/string (legacy) or an array of image URLs (new extractor format).
    let image = null;
    let images = [];
    const rawImages = [
      ...(Array.isArray(raw.image) ? raw.image : raw.image ? [raw.image] : []),
      ...(Array.isArray(raw.images) ? raw.images : raw.images ? [raw.images] : []),
    ];
    for (const candidate of rawImages) {
      if (typeof candidate !== "string") {
        rowErrors.push(`Question #${num}: every "image" entry must be a URL string.`);
        continue;
      }
      const safe = sanitizeHttpUrl(candidate);
      if (!safe) {
        rowErrors.push(`Question #${num}: "image" entries must be valid http:// or https:// URLs (max ${LIMITS.MAX_URL} chars).`);
      } else if (!images.includes(safe)) {
        images.push(safe);
      }
    }
    image = images[0] || null;
    images = images.slice(1);

    // Optional images attached to individual options: { A: [url], B: [url], ... }.
    const optionImages = { A: [], B: [], C: [], D: [] };
    if (raw.optionImages !== undefined && raw.optionImages !== null) {
      if (!raw.optionImages || typeof raw.optionImages !== "object" || Array.isArray(raw.optionImages)) {
        rowErrors.push(`Question #${num}: "optionImages" must be an object keyed by A, B, C, and D.`);
      } else {
        for (const key of OPTION_KEYS) {
          const entries = Array.isArray(raw.optionImages[key])
            ? raw.optionImages[key]
            : raw.optionImages[key] ? [raw.optionImages[key]] : [];
          for (const candidate of entries) {
            if (typeof candidate !== "string" || !sanitizeHttpUrl(candidate)) {
              rowErrors.push(`Question #${num}: optionImages.${key} must contain valid http:// or https:// URLs.`);
            } else if (!optionImages[key].includes(sanitizeHttpUrl(candidate))) {
              optionImages[key].push(sanitizeHttpUrl(candidate));
            }
          }
        }
      }
    }

    let subject = defaultSubject;
    if (raw.subject !== undefined && raw.subject !== null && String(raw.subject).trim() !== "") {
      if (typeof raw.subject !== "string") {
        rowErrors.push(`Question #${num}: "subject" must be a string.`);
      } else if (raw.subject.trim().length > LIMITS.MAX_SUBJECT) {
        rowErrors.push(`Question #${num}: "subject" exceeds ${LIMITS.MAX_SUBJECT} characters.`);
      } else {
        subject = raw.subject.trim();
      }
    }

    if (rowErrors.length) {
      errors.push(...rowErrors);
    } else {
      validCount += 1;
      questions.push({
        id,
        question: qText,
        options: normalizedOptions,
        answer,
        explanation,
        image,
        images,
        optionImages,
        subject,
      });
    }
  });

  return {
    valid: errors.length === 0 && validCount > 0 && validCount === totalCount,
    errors,
    warnings,
    questions,
    validCount,
    totalCount,
  };
}

/**
 * Validates either a raw questions array or a wrapped { exam?, questions } payload.
 * @param {unknown} payload
 * @param {{ expectedCount?: number|null, defaultSubject?: string }} [opts]
 */
export function validateQuestionPayload(payload, opts = {}) {
  let examMeta = null;
  let list = payload;
  let expectedCount = opts.expectedCount ?? null;
  let defaultSubject = opts.defaultSubject || "";

  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    if (payload.exam && typeof payload.exam === "object" && !Array.isArray(payload.exam)) {
      const e = payload.exam;
      examMeta = {
        title: typeof e.title === "string" ? e.title.trim() : "",
        description: typeof e.description === "string" ? e.description.trim() : "",
        subject: typeof e.subject === "string" && SUBJECTS.includes(e.subject.trim()) ? e.subject.trim() : "",
        durationMinutes: Number.isFinite(Number(e.durationMinutes)) ? Number(e.durationMinutes) : null,
        marksPerQuestion: Number.isFinite(Number(e.marksPerQuestion)) ? Number(e.marksPerQuestion) : null,
        negativeMarking: Number.isFinite(Number(e.negativeMarking)) ? Number(e.negativeMarking) : null,
        totalQuestions: Number.isFinite(Number(e.totalQuestions)) ? Number(e.totalQuestions) : null,
        shuffleQuestions: typeof e.shuffleQuestions === "boolean" ? e.shuffleQuestions : null,
        shuffleOptions: typeof e.shuffleOptions === "boolean" ? e.shuffleOptions : null,
        status: ["draft", "published", "archived"].includes(e.status) ? e.status : null,
        instructions: Array.isArray(e.instructions) ? e.instructions.map((s) => String(s).trim()).filter(Boolean) : null,
      };
      if (examMeta.totalQuestions && examMeta.totalQuestions > 0 && expectedCount === null) {
        expectedCount = examMeta.totalQuestions;
      }
      if (examMeta.subject && !defaultSubject) {
        defaultSubject = examMeta.subject;
      }
    }
    if (Array.isArray(payload.questions)) {
      list = payload.questions;
    } else {
      return {
        valid: false,
        errors: ['JSON object must contain a "questions" array.'],
        warnings: [],
        questions: [],
        validCount: 0,
        totalCount: 0,
        examMeta,
      };
    }
  }

  const result = validateQuestions(list, { expectedCount, defaultSubject });
  return { ...result, examMeta };
}

/**
 * Parses JSON text and validates the contained exam/questions payload.
 * @param {string} text
 * @param {{ expectedCount?: number|null, defaultSubject?: string }} [opts]
 */
export function parseAndValidateJsonText(text, opts = {}) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) {
    return {
      valid: false,
      errors: ["Paste or upload a JSON file first."],
      warnings: [],
      questions: [],
      validCount: 0,
      totalCount: 0,
      examMeta: null,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      valid: false,
      errors: [`Invalid JSON syntax: ${err instanceof Error ? err.message : "check commas, quotes, and brackets."}`],
      warnings: [],
      questions: [],
      validCount: 0,
      totalCount: 0,
      examMeta: null,
    };
  }
  return validateQuestionPayload(parsed, opts);
}

/**
 * Generates a downloadable, valid bilingual JSON template.
 * @param {number} [count=2]
 */
export function buildTemplateJson(count = 2) {
  const safeCount = Math.max(1, Math.min(LIMITS.MAX_QUESTIONS, Math.floor(count)));
  const questions = [];

  if (safeCount === 2) {
    questions.push(
      {
        id: "q1",
        question: "কোষের শক্তিঘর (Powerhouse of the cell) কোনটি?",
        subject: "Botany",
        options: {
          A: "রাইবোজোম (Ribosome)",
          B: "মাইটোকন্ড্রিয়া (Mitochondria)",
          C: "গলগি বডি (Golgi body)",
          D: "লাইসোজোম (Lysosome)",
        },
        answer: "B",
        explanation: "মাইটোকন্ড্রিয়া সবাত শ্বসনের মাধ্যমে ATP উৎপাদন করে।",
        image: null,
      },
      {
        id: "q2",
        question: "Which blood group is commonly called the universal donor for red blood cells?",
        subject: "Zoology",
        options: {
          A: "AB positive",
          B: "O positive",
          C: "O negative",
          D: "A negative",
        },
        answer: "C",
        explanation: "O negative red blood cells lack A, B, and Rh(D) surface antigens.",
        image: null,
      }
    );
  } else {
    for (let i = 1; i <= safeCount; i += 1) {
      questions.push({
        id: `q${i}`,
        question: `Question ${i} text (replace with your Bangla or English question)`,
        subject: "Botany",
        options: {
          A: `Option A for question ${i}`,
          B: `Option B for question ${i}`,
          C: `Option C for question ${i}`,
          D: `Option D for question ${i}`,
        },
        answer: "A",
        explanation: "",
        image: null,
      });
    }
  }

  return {
    exam: {
      title: safeCount === 80 ? "JU-D Full Model Test" : "JU-D Sample Model Test",
      description: "Replace the title, subject, and questions before publishing. JU-D preset: 80 Q × 1.125 = 90 marks (+ 10 GPA marks = 100).",
      subject: "Botany",
      durationMinutes: LIMITS.DEFAULT_DURATION_MIN,
      totalQuestions: safeCount,
      marksPerQuestion: 1.125,
      negativeMarking: 0.20,
      shuffleQuestions: true,
      shuffleOptions: true,
      status: "draft",
      instructions: [
        "Each correct answer awards 1.125 marks.",
        "Each wrong answer deducts 0.20 marks.",
        "Skipped answers award 0 marks.",
        "The timer cannot be paused once started.",
      ],
    },
    questions,
  };
}