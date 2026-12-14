export const skillName = text => text.normalize('NFKC').trim().replace(/\s+/g, ' ');
const skillKey = text => skillName(text).toLowerCase();
const counts = () => ({ independent: 0, assisted: 0, selfReported: 0, skipped: 0 });

// Rows are committed steps, newest first. Rewinding a course removes the old result
// from the next snapshot without a separate, potentially stale mastery ledger.
export function learningProfile(rows, skill) {
  const filter = skill && skillKey(skill);
  const totals = counts(), skills = new Map();
  let untagged = 0;
  for (const row of rows) {
    const key = row.skill && skillKey(row.skill);
    if (filter && key !== filter) continue;
    const outcome = row.outcome === 'self_reported' ? 'selfReported' : row.outcome;
    if (!Object.hasOwn(totals, outcome)) continue;
    totals[outcome] += 1;
    if (!key) { untagged += 1; continue; }
    if (!skills.has(key)) {
      skills.set(key, {
        skill: row.skill, ...counts(), attempts: 0, independentVariants: 0,
        latest: { lessonId: row.lessonId, stepNumber: row.stepNumber, outcome: row.outcome },
        status: row.outcome === 'independent' ? (row.variant ? 'transferred' : 'independent')
          : row.outcome === 'self_reported' ? 'unverified' : 'practice',
      });
    }
    const record = skills.get(key);
    if (record.status === 'independent' && record.attempts === 1 && outcome === 'independent') {
      record.status = 'consistent';
    }
    record.attempts += 1;
    record[outcome] += 1;
    if (row.variant && outcome === 'independent') record.independentVariants += 1;
  }
  return { totals, untagged, skills: [...skills.values()] };
}

export function guidance(lesson) {
  const step = lesson.steps[lesson.index];
  const mode = lesson.detailMode || 'auto';
  const plan = (detail, reason, pace = [null, 'goal', 'normal', 'small'][detail]) => ({ mode, detail, pace, reason });
  if (mode === 'manual' || !step) return plan(lesson.detail);
  if (step.scaffold) return plan(3, '先完成一个小动作，再回到原目标。');
  if (step.scaffolded) return plan(3, '已回到原题，按原验收标准重新核查。');
  if (step.failed + step.hints >= 2 && step.verification?.verdict !== 'pass' && !step.outcome && lesson.steps.length < 60) {
    return plan(3, '本步多次未通过或需要提示。用 coach_replan(scope="scaffold") 补一个可单独核查的小练习，保留原目标。', 'scaffold');
  }
  if (step.failed || step.hints) return plan(3, '换个例子解释本步卡点，一次只讲一个动作。');
  const previous = step.skill && lesson.steps.slice(0, lesson.index)
    .findLast(s => !s.scaffold && s.skill?.toLowerCase() === step.skill.toLowerCase());
  if (previous ? ['assisted', 'skipped'].includes(previous.outcome) : step.priorStatus === 'practice') {
    return plan(3, '上次同技能需要帮助或跳过，从一个小动作开始。');
  }
  if (!previous && ['transferred', 'consistent'].includes(step.priorStatus)) {
    return plan(1, '同技能已有独立练习记录，先给目标和验收标准。');
  }
  const recent = lesson.steps.slice(Math.max(0, lesson.index - 2), lesson.index);
  if (recent.length === 2 && recent.every(s => s.outcome === 'independent' && !s.failed && !s.scaffold)) {
    return plan(1, '最近两步顺利独立完成，先让用户自己尝试。');
  }
  return plan(lesson.detail);
}

export function recordFailure(step, feedbackKey) {
  if (step.lastFailedFeedback === feedbackKey) return;
  step.lastFailedFeedback = feedbackKey;
  step.failed += 1;
}
