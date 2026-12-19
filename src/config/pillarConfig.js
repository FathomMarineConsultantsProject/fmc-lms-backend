// Analytics Live pillar settings.
//
// Pillar VALUES are always calculated live from the database.
// Only the REQUIRED levels and the optional training target are configured here.
// Each can be overridden with an environment variable, e.g. PILLAR_REQUIRED_LEARN=60
// (admin-editable settings were raised but not decided yet).
//
// Formulas (see analyticsLiveController.js):
//   learn        = completed training enrolments / eligible enrolments
//   competency   = passed assessments / evaluated assessments
//   immersive    = Unity completion signal. Not available until the Unity
//                  apps send completions; stays null (never faked) until then.
//   assurance    = valid certificates / certificates held
//   intelligence = average stored matrix readiness score

const num = (name, fallback) => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
};

export const PILLARS = [
  { key: "learn", label: "Learn" },
  { key: "competency", label: "Competency" },
  { key: "immersive", label: "Immersive" },
  { key: "assurance", label: "Assurance" },
  { key: "intelligence", label: "Intelligence" },
];

export const PILLAR_REQUIRED = {
  learn: num("PILLAR_REQUIRED_LEARN", 50),
  competency: num("PILLAR_REQUIRED_COMPETENCY", 50),
  immersive: num("PILLAR_REQUIRED_IMMERSIVE", 50),
  assurance: num("PILLAR_REQUIRED_ASSURANCE", 50),
  intelligence: num("PILLAR_REQUIRED_INTELLIGENCE", 50),
};

// Target line for the Training Completion Trend. null = no target line.
export const TRAINING_TARGET = num("TRAINING_COMPLETION_TARGET", null);
