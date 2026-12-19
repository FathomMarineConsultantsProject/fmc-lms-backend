// Maps free-text seafarer ranks to the rank groups and departments used by
// the Analytics Live dashboard. Ranks are typed in many styles
// ("2/O", "Second Officer", "2nd off"), so matching is pattern based.

const norm = (r) =>
  String(r || "")
    .toLowerCase()
    .replace(/[.\-_,]/g, " ")
    .replace(/[\/\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

// Order matters: first match wins. Ranks are stored as codes and free text
// (CHCK, TDCK, 3OFF, 2ENG, GRES, ORSE, "3rd/Off", "Able Seaman 1"...).
const RULES = [
  ["Catering", /\b(cook|ccok|2cok|chck|mess|messman|stwd|steward|galley|chef)\b/],
  ["Engine ratings", /\b(wiper|oiler|gres|greaser|motorman|pumpman)\b/],
  ["Deck ratings", /\b(ab\d?|able|ordinary|orse|os\d?|bosun|bosn|boatswain|tdck|fitter|fiter|fttr|ftr|deck hand|deckhand)\b/],
  [
    "Engine officers",
    /\b(4eng|3eng|2eng|ceng|ce|[1-4]e|[1-4] e|chief eng\w*|ch eng|(2nd|3rd|4th|second|third|fourth) eng\w*|eto|ee|elec\w*|elct|jele|electr\w*|engineer|ecdt|eng cadet)\b/,
  ],
  [
    "Deck officers & cadets",
    /\b(master|mstr|captain|capt|chief off\w*|c off|coff|co|ch off|chief mate|[1-4](st|nd|rd|th)? ?(o|off|officer)|(first|second|third|fourth) officer|[1-4]off|dcdt|deck cadet|cadet|officer|mate)\b/,
  ],
];

export const RANK_GROUPS = [
  "Deck officers & cadets",
  "Deck ratings",
  "Engine officers",
  "Engine ratings",
  "Catering",
];

export function rankGroup(rank) {
  const text = norm(rank);
  if (!text) return "Other";
  for (const [group, re] of RULES) {
    if (re.test(text)) return group;
  }
  return "Other";
}

export function departmentOf(rank) {
  const g = rankGroup(rank);
  if (g.startsWith("Deck")) return "Deck";
  if (g.startsWith("Engine")) return "Engine";
  if (g === "Catering") return "Catering";
  return "Other";
}
