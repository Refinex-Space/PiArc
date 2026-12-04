// One transcript row by id: picks the component of its kind (one per P0 row type, architecture
// section 8.2) and keeps a row that fails to render from taking the transcript down with it
// (I50: an error boundary per row).
import { Component, memo, useLayoutEffect, useRef, type ErrorInfo, type ReactNode } from 'react';

import { AutomationCard } from '../../automations/AutomationCard.js';
import { MediaGeneration } from './MediaGeneration.js';
import { isMediaTool } from '../../../shared/media-generation.js';
import type { PermissionMode } from '@piarc/protocol';
import { useDetail } from '../detail.js';
import { useT } from '../../app/app-context.js';
import {
  useExpanded,
  useTranscriptRow,
  useTranscriptRows,
  useTranscriptServices,
  useTranscriptView,
} from '../services.js';
import { useElapsedText } from './common.js';
import { StepRow } from './parts.js';
import type { WorkSection } from '../../store/completed-work.js';
import { rowLabel } from '../row-label.js';
import { useListActions } from './list-actions.js';
import { AgentMessageRow, OptimisticRow, ThinkingRow, UserMessageRow } from './messages.js';
import { ApprovalCard } from './ApprovalCard.js';
import { PlanApprovalCard } from '../../approvals/PlanApprovalCard.js';
import { ElicitationCard } from '../../approvals/ElicitationCard.js';
import { QuestionForm } from '../../approvals/QuestionForm.js';
import { OWN_ROW_TOOLS } from '../../store/transcript.js';
import { HostToolRow } from './harness.js';
import { CompactionRow, ErrorCard, ReminderRow, UncertainCard, WorkingRow } from './status.js';
import { SubagentCard } from './subagent.js';
import { BashCard, FileChangeCard, ToolGroupRow } from './tools.js';
import { BrowserCard } from './browser.js';
import { WebSearchCard } from './web-search.js';
import { FoldedVerification } from './VerificationReceipt.js';

function useCommitted(id: string): void {
  const { renderCounter } = useTranscriptServices();
  const { rowCommitted } = useListActions();
  const mounted = useRef(false);
  // Runs after every commit of the row: counts actual re-renders (not render attempts, and not
  // the first mount of a row scrolled into view), and lets the list keep the bottom in view
  // before the frame is painted.
  useLayoutEffect(() => {
    if (mounted.current) {
      renderCounter?.note(id);
    }
    mounted.current = true;
    rowCommitted();
  });
}

function RowFailed() {
  const t = useT();
  return (
    <div className="row row-failed muted" data-testid="row-failed" role="note">
      {t('transcript.rowFailed')}
    </div>
  );
}

/** Contains a render failure to its row. */
export class RowBoundary extends Component<
  { readonly id: string; readonly children: ReactNode },
  { readonly failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error(`[transcript] row ${this.props.id} failed to render`, error, info.componentStack);
  }

  override render(): ReactNode {
    return this.state.failed ? <RowFailed /> : this.props.children;
  }
}

function WorkDisclosure({ row }: { row: WorkSection }) {
  const t = useT();
  const elapsed = useElapsedText();
  const { transcript } = useTranscriptView();
  const { revealVerification } = useListActions();
  const [open, setOpen] = useExpanded(row.id, false);
  const calls = row.members.flatMap((id) => {
    const child = transcript.row(id);
    return child?.kind === 'group' ? child.members : [];
  });
  return (
    <div className="row" data-compact-activity>
      <StepRow
        state="done"
        verb={
          row.durationMs === undefined
            ? t('transcript.work.details')
            : t('transcript.work.elapsed', { time: elapsed(row.durationMs) })
        }
        outcome={
          row.failures > 0 ? t('transcript.work.failures', { count: row.failures }) : undefined
        }
        expanded={open}
        onToggle={() => {
          setOpen(!open);
        }}
        lineTestId="completed-work-toggle"
      />
      {!open && (
        <FoldedVerification
          ids={calls}
          onSource={(toolId) => {
            const group = row.members.find((id) => {
              const candidate = transcript.row(id);
              return candidate?.kind === 'group' && candidate.members.includes(toolId);
            });
            if (group !== undefined) revealVerification?.(group, toolId);
          }}
        />
      )}
    </div>
  );
}

function ModeChangeRow({ mode }: { readonly mode: PermissionMode }) {
  const t = useT();
  return (
    <div className="row row-mode-change" data-testid="mode-change-row">
      {t('approval.modeChanged', { mode: t(`approval.mode.${mode}`) })}
    </div>
  );
}

const RowContent = memo(function RowContent({ id }: { readonly id: string }) {
  const row = useTranscriptRow(id);
  useCommitted(id);
  switch (row?.kind) {
    case undefined:
      return null;
    case 'optimistic':
      return <OptimisticRow row={row} />;
    case 'work':
      return <WorkDisclosure row={row} />;
    case 'group':
      return <ToolGroupRow id={id} members={row.members} />;
    case 'error':
      return <ErrorCard row={row} />;
    case 'uncertain':
      return <UncertainCard row={row} />;
    case 'approval':
      switch (row.request.kind) {
        case 'plan':
          return <PlanApprovalCard request={row.request} />;
        case 'elicitation':
          return <ElicitationCard request={row.request} />;
        case 'question':
          return <QuestionForm request={row.request} />;
        default:
          return <ApprovalCard request={row.request} />;
      }
    case 'working':
      return <WorkingRow />;
    case 'item':
      break;
  }
  const { item } = row;
  switch (item.type) {
    case 'userMessage':
      return (
        <UserMessageRow id={id} item={item} turnId={row.turnId} at={row.at ?? row.startedAt} />
      );
    case 'agentMessage':
      return <AgentMessageRow id={id} item={item} at={row.at ?? row.endedAt ?? row.startedAt} />;
    case 'reasoning':
      return <ThinkingRow id={id} item={item} startedAt={row.startedAt} endedAt={row.endedAt} />;
    case 'commandExecution':
      return <BashCard id={id} item={item} startedAt={row.startedAt} />;
    case 'fileChange':
      return <FileChangeCard id={id} item={item} />;
    case 'permissionModeChanged':
      return <ModeChangeRow mode={item.mode} />;
    case 'contextCompaction':
      return <CompactionRow id={id} item={item} />;
    case 'reminder':
      return <ReminderRow id={id} item={item} />;
    case 'subagent':
      return <SubagentCard id={id} item={item} startedAt={row.startedAt} />;
    case 'webSearch':
      return <WebSearchCard id={id} item={item} />;
    case 'browser':
      return <BrowserCard id={id} item={item} />;
    case 'mcpToolCall':
      if (item.media?.length)
        return (
          <div className="row row-generated-media">
            {item.media.map((a) => (
              <MediaGeneration
                embedded
                key={a.id}
                tool={
                  a.kind === 'video'
                    ? 'GenerateVideo'
                    : a.kind === 'audio'
                      ? 'GenerateSpeech'
                      : 'GenerateImage'
                }
                call={item.itemId + '#media-' + String(a.index)}
                turn={row.turnId}
                status={item.status}
              />
            ))}
          </div>
        );
      return <ToolGroupRow id={id} members={[id]} />;
    case 'dynamicToolCall':
      if (item.tool === 'AutomationCreate' || item.tool === 'AutomationManage')
        return <AutomationCard item={item} />;
      if (isMediaTool(item.tool))
        return (
          <MediaGeneration
            tool={item.tool}
            call={item.itemId}
            turn={row.turnId}
            status={item.status}
            requestedRatio={item.arguments.ratio}
          />
        );
      if (OWN_ROW_TOOLS.has(item.tool)) return <HostToolRow id={id} item={item} />;
      return <ToolGroupRow id={id} members={[id]} />;
    default:
      // Other tool calls are shown inside tool groups.
      return <ToolGroupRow id={id} members={[id]} />;
  }
});

/** One transcript row by id. */
export const RowView = memo(function RowView({ id }: { readonly id: string }) {
  return (
    <RowBoundary id={id}>
      <RowContent id={id} />
    </RowBoundary>
  );
});

const NO_MEMBERS: readonly string[] = [];

/** What a screen reader hears when it enters row `id` (`row-label.ts`). */
export function useRowLabel(id: string): string | undefined {
  const t = useT();
  const compact = useDetail() === 'normal';
  const row = useTranscriptRow(id);
  const memberIds = row?.kind === 'group' ? row.members : NO_MEMBERS;
  const members = useTranscriptRows(memberIds);
  if (row === undefined) return undefined;
  return rowLabel(
    row,
    t,
    (member) => {
      const found = members[memberIds.indexOf(member)];
      return found?.kind === 'item' ? found.item : undefined;
    },
    compact,
  );
}

/** Row `id` as an article of a feed, named by its description (a subagent's transcript). */
export function RowArticle({ id }: { readonly id: string }) {
  const label = useRowLabel(id);
  return (
    <div role="article" aria-label={label}>
      <RowView id={id} />
    </div>
  );
}
