import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { GoalContract, SessionGoal } from '@piarc/protocol';
import { useT } from '../app/app-context.js';
import { requestLocate } from '../store/locate.js';
import type { SessionTranscript } from '../store/transcript.js';
import { reason } from '../shell/errors.js';

export function newGoalContract(objective: string): GoalContract {
  return {
    objective,
    constraints: '',
    criteria: [{ id: crypto.randomUUID(), text: objective, method: 'human' }],
    budget: { turns: 12, tokens: 40000, minutes: 45, strictTokens: false },
  };
}
async function query(id: string, command: object): Promise<SessionGoal | null> {
  const raw: unknown = JSON.parse(await window.piarc.goalRequest(id, JSON.stringify(command)));
  if (raw === null) return null;
  if (
    typeof raw !== 'object' ||
    !('sessionId' in raw) ||
    raw.sessionId !== id ||
    !('contract' in raw) ||
    !('version' in raw)
  )
    throw new Error('Invalid goal response');
  return raw as SessionGoal;
}
export function useGoal(
  id: string,
  transcript: SessionTranscript,
  open: boolean,
  onError: (s: string) => void,
) {
  const t = useT();
  const [issue, setIssue] = useState<string>();
  const [goal, setGoal] = useState<SessionGoal | null>(null);
  const [draft, setDraft] = useState<GoalContract | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [archive, setArchive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState<'clear' | 'cancel' | null>(null);
  const session = useRef(id);
  session.current = id;
  const expected = useRef<Pick<SessionGoal, 'version' | 'revision' | 'id'> | null>(null);
  const version = useSyncExternalStore(
    useCallback((fn) => transcript.subscribeState(fn), [transcript]),
    () => transcript.goalRevision,
  );
  useEffect(() => {
    let live = true;
    if (open && typeof window.piarc.goalRequest === 'function')
      void query(id, { action: 'get' }).then(
        (g) => {
          if (live) setGoal(g);
        },
        () => {
          if (live) onError(t('goal.historyError'));
        },
      );
    return () => {
      live = false;
    };
  }, [id, open, version, onError, t]);
  useEffect(() => {
    setIssue(undefined);
    setDraft(null);
    setExpanded(false);
    setConfirm(null);
    setArchive(false);
  }, [id]);
  const change = async (
    action: string,
    fields: object = {},
    base: Pick<SessionGoal, 'version' | 'revision' | 'id'> | null = goal,
  ) => {
    if (busy) return;
    setBusy(true);
    setIssue(undefined);
    try {
      const g = await query(id, {
        action,
        commandId: crypto.randomUUID(),
        ...(base ? { goalId: base.id, version: base.version, revision: base.revision } : {}),
        ...fields,
      });
      if (session.current !== id) return;
      setGoal(g);
      setDraft(null);
      setConfirm(null);
      if (g === null) setExpanded(false);
    } catch (e) {
      if (session.current === id) {
        const text = reason(e);
        const label = text.includes('staleGoal')
          ? t('goal.stale')
          : text.includes('unsettledRequest')
            ? t('goal.reason.uncertainBudget')
            : text.includes('budgetExhausted') || text.includes('deadlineReached')
              ? t('goal.reason.budgetExhausted')
              : text.includes('projectTrustRequired')
                ? t('goal.trustNeeded')
                : t('goal.actionFailed');
        setIssue(label);
        setExpanded(true);
      }
    } finally {
      if (session.current === id) setBusy(false);
    }
  };
  const reveal = (ref: string) => {
    const receipt = transcript.verificationRows().find((r) => r.fact.attemptId === ref);
    if (!receipt) return;
    const row = transcript.row(receipt.fact.toolCallId);
    if (row?.kind === 'item') requestLocate(id, receipt.fact.toolCallId);
  };
  const command = (args: string) => {
    const arg = args.trim();
    if (arg === 'history') {
      setArchive(true);
      setExpanded(true);
      return;
    }
    setArchive(false);
    setExpanded(true);
    if (!goal) {
      expected.current = null;
      setDraft(
        newGoalContract(
          ['status', 'edit', 'pause', 'resume', 'cancel', 'clear'].includes(arg) ? '' : arg,
        ),
      );
      return;
    }
    if (arg === 'edit') {
      expected.current = goal;
      setDraft(structuredClone(goal.contract));
    } else if (arg === 'pause' || arg === 'resume') void change(arg);
    else if (arg === 'clear' || arg === 'cancel') setConfirm(arg);
  };
  return {
    id,
    issue,
    reveal,
    transcript,
    archive,
    setArchive,
    goal: goal?.sessionId === id ? goal : null,
    draft,
    setDraft,
    expanded,
    setExpanded,
    busy,
    confirm,
    setConfirm,
    command,
    change,
    expected,
  };
}
export type GoalView = ReturnType<typeof useGoal>;
