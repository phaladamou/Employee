/** Normalize for matching: lowercase, accents stripped, punctuation spaced. */
function norm(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9\s:]/g, " ");
}

const MISSION_WORDS = [
  "mission",
  "analyse",
  "analyze",
  "cree",
  "create",
  "ecris",
  "ecrire",
  "write",
  "inspecte",
  "inspect",
  "explore",
  "corrige",
  "corriger",
  "fix",
  "cherche",
  "chercher",
  "search",
  "find",
  "trouve",
  "trouver",
  "liste",
  "lister",
  "list",
  "montre",
  "montrer",
  "show",
  "compte",
  "compter",
  "count",
  "resume",
  "summarize",
  "summary",
  "verifier",
  "verifie",
  "verify",
  "check",
  "executer",
  "execute",
  "lancer",
  "lance",
  "afficher",
  "affiche",
  "donne",
  "donner",
  "run",
  "faire",
  "fais",
  "faites",
  "font",
];

/**
 * Question patterns that must never route to missions even though they
 * contain action verbs ("que fais-tu ?" asks, it does not order).
 */
const ANTI_PATTERNS: RegExp[] = [
  /\bque\b[\w\s]{0,12}\bfais\b/,
  /what are you doing/,
  /what do you do/,
];

function stripAntiPatterns(normalized: string): string {
  let out = normalized;
  for (const re of ANTI_PATTERNS) out = out.replace(re, " ");
  return out;
}

/** Research questions are missions: answering needs tools, not chatter. */
const RESEARCH_PATTERNS = [
  "qui est",
  "qui sont",
  "qu est ce que",
  "qu est ce qu",
  "c est quoi",
  "what is",
  "who is",
  "que sais tu",
  "parle moi de",
  "tell me about",
  "renseigne",
];

/** ...unless the question is about the agent itself. */
const SELF_QUESTION_RE =
  /qui es tu|ton nom|your name|who are you|c est quoi ton|presente toi|qui etes vous|comment tu t appelles|what is your name|de toi|about yourself/;

/** Typo-tolerant roots: "xcherxcher" and "recherche" both mean search. */
const SEARCH_ROOTS = ["cherch"];

const MISSION_RE = new RegExp(`\\b(?:${MISSION_WORDS.join("|")})\\b`);

const SMALLTALK_PATTERNS = [
  "bonjour",
  "salut",
  "coucou",
  "hello",
  "bonsoir",
  "bonne journee",
  "bonne soiree",
  "merci",
  "thanks",
  "thank you",
  "thx",
  "au revoir",
  "aurevoir",
  "adieu",
  "bye",
  "goodbye",
  "a bientot",
  "a plus",
  "ca va",
  "comment vas",
  "comment allez",
  "tu vas bien",
  "vous allez bien",
  "la forme",
  "how are you",
  "how is it going",
];

/** True when the input carries an action intent (mission), regardless of smalltalk. */
export function hasActionIntent(content: string): boolean {
  const n = stripAntiPatterns(norm(content));
  const padded = ` ${n} `;
  if (SELF_QUESTION_RE.test(n)) return false;
  if (RESEARCH_PATTERNS.some((p) => padded.includes(` ${p} `))) return true;
  if (SEARCH_ROOTS.some((r) => n.includes(r))) return true;
  return MISSION_RE.test(n);
}

export function classifyInput(content: string): "conversation" | "mission" {
  return hasActionIntent(content) ? "mission" : "conversation";
}

/**
 * True ONLY for pure smalltalk: a greeting/thanks/farewell with nothing else.
 * Anything substantial ("salut, quelle heure est-il ?") goes to the agent,
 * which decides for itself whether tools are needed.
 */
export function isSmallTalk(content: string): boolean {
  // Ignore inbox framing ("[Message from X]: ") when counting words.
  const bare = content.replace(/^\[message from [^\]]+\]:\s*/i, "");
  const n = ` ${norm(bare)} `;
  if (hasActionIntent(content)) return false;
  const hasGreeting = /\bhi\b/.test(n) || /\bhey\b/.test(n) || SMALLTALK_PATTERNS.some((p) => n.includes(` ${p} `));
  if (!hasGreeting) return false;
  let rest = n;
  for (const p of SMALLTALK_PATTERNS) rest = rest.split(` ${p} `).join(" ");
  rest = rest.replace(/\bhi\b|\bhey\b/g, " ").replace(/[^a-z\s]/g, " ");
  const words = rest.split(/\s+/).filter((w) => w !== "");
  return words.length <= 2;
}
