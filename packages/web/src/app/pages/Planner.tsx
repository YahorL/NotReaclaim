import { useMemo, useState, useEffect, useRef, type RefObject } from 'react';
import { useNavigate } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { DndContext, DragOverlay, type DragEndEvent, type DragMoveEvent, type DragStartEvent } from '@dnd-kit/core';
import type { CalendarEvent, ScheduledBlock, Task, UpdateScheduledBlockInput } from '../../api/types';
import { ApiError } from '../../api/client';
import { queryKeys, useScheduleQuery, useCalendarEventsQuery, useSchedulePreviewQuery, useReplanMutation, useUpdateScheduledBlockMutation, useDeleteScheduledBlockMutation, useDeleteCalendarEventMutation, useUpdateCalendarEventMutation, useCreateScheduledBlockMutation, useTasksQuery, useHabitsQuery, useCategoriesQuery, useUpdateTaskMutation, useDeleteTaskMutation, useSettingsQuery, usePendingPlannerWrites, useUndoNotHereMutation, useResumeTaskMutation } from '../../api/queries';
import { useToast } from '../shell/ToastProvider';
import { WARNING_TOAST_MS } from '../shell/PlannerWriteFeedback';
import { dayColumns, daysThatFit, shiftDays, dayAnchor, rangeLabel, weekdayLabel } from '../planner/weekModel';
import { toIso } from '../lib/time';
import { isOverlayOpen } from '../lib/overlay';
import { useTimezone } from '../settings/useTimezone';
import { SkippedSlots, SKIPPED_UNDO_FAILED_TEXT } from '../planner/SkippedSlots';
import { useElementWidth } from '../planner/useElementWidth';
import { useCompactWidth, usePointerCoarse } from '../lib/useMediaQuery';
import { saveErrorText } from '../lib/saveError';
import { useDragToScheduleSensors, pointerFirstCollision } from '../dnd/sensors';
import { makeAnnouncements, POINTER_ONLY_DRAG_INSTRUCTIONS } from '../dnd/announcements';
import { useLivePointerY } from '../dnd/useLivePointerY';
import { dayDropFromOver, dayIndexFromDroppableId, draggedTaskId, panelTaskDraggableId, scheduleDropResult, type DayDropTarget } from '../planner/scheduleDrop';
import { shouldCollapseSheet } from '../planner/dragSheet';
import { endedSlotRefusal } from '../planner/endedSlot';
import { Sheet } from '../components/Sheet';
import { DrawerHost, DESKTOP_DRAWER_SLOT } from '../components/DrawerHost';
import { WeekGrid } from '../planner/WeekGrid';
import { PlannerTaskPanel, type PanelTab } from '../planner/PlannerTaskPanel';
import { UnscheduledCard } from '../planner/UnscheduledCard';
import { NextUpCard } from '../planner/NextUpCard';
import { summarizeUnscheduled } from '../planner/unscheduledSummary';
import { TaskDrawer } from '../tasks/TaskDrawer';
import { EventDrawer } from '../planner/EventDrawer';
import { labelBlocksWithSubtasks } from '../planner/blockLabels';
import { BlockDetailCard, type BlockDetail } from '../planner/BlockDetailCard';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { classifyBlock } from '../planner/weekModel';
import { usePlannerFilters, isFilteredOut, ALL_SHOWN } from '../planner/usePlannerFilters';
import { newBlockIds, dropInDelays, dropInDuration } from '../planner/replanDiff';
import { GoogleUnreachableLine } from '../shell/GoogleUnreachableNote';
import { usePrefersReducedMotion } from '../../theme/usePrefersReducedMotion';
import { useDelayedKeys } from '../lib/useDelayed';
import { pendingTileKeys, dropPlaceholdersFrom } from '../planner/pendingWrites';
import { isRunningBlock, nextBoundaryMs, useTrackingMode } from '../shell/currentOrNext';
import { useStopAndPause } from '../shell/useStopAndPause';
import { useRerenderAt } from '../lib/useRerenderAt';
import { nextPauseEndMs } from '../tasks/pause';

/** The Re-plan spinner shows at least this long, so a fast replan does not flicker the button. */
export const REPLAN_MIN_SPIN_MS = 600;

/** Glass panels rise in on route mount, 60ms apart (spec §5.6). Literal classes for the JIT. */
const RISE = ['animate-rise', 'animate-rise [animation-delay:60ms]', 'animate-rise [animation-delay:120ms]', 'animate-rise [animation-delay:180ms]'] as const;
const RISE_TOTAL_MS = 600 + 180 + 100;
const NO_BLOCKS: ScheduledBlock[] = [];
const NO_EVENTS: CalendarEvent[] = [];

const DRAWER_DESKTOP_CLASS = `${DESKTOP_DRAWER_SLOT} z-50`;

/** How long the "Moved elsewhere — Undo" toast stays (long enough to reach its button). */
export const NOT_HERE_TOAST_MS = 8000;
/** Said when Undo of "not here" fails (no marker, a server error, or no answer). */
export const UNDO_FAILED_TEXT = SKIPPED_UNDO_FAILED_TEXT;

/** The focusable body of the tile with this key (`b:<id>` / `e:<id>`), when it is on screen. */
function tileBodyOf(key: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-block-key="${key}"] [data-testid="block-body"]`);
}

export function Planner({ now = () => Date.now() }: { now?: () => number }) {
  const nowMs = now();
  const settingsQ = useSettingsQuery();
  const zone = useTimezone();
  // Visual day boundary: with 180 a column runs 03:00 → 03:00, so 01:30 still shows as "today".
  const dayStartMinute = settingsQ.data?.dayStartMinute ?? 0;
  const [viewStartMs, setViewStartMs] = useState(() => dayAnchor(nowMs, zone, dayStartMinute));
  const [gridRef, gridWidth] = useElementWidth<HTMLDivElement>();
  // Viewport switch, not pane width: the grid pane is only ~640px on a 1280px desktop, so
  // inferring "compact" from gridWidth would put a real desktop on the phone geometry.
  const compact = useCompactWidth();
  // One media-query subscription for the whole page rather than one per tile.
  const coarse = usePointerCoarse();
  const dayCount = daysThatFit(gridWidth, compact);
  const days = useMemo(() => dayColumns(viewStartMs, dayCount, zone, dayStartMinute), [viewStartMs, dayCount, zone, dayStartMinute]);
  const rangeFromIso = toIso(viewStartMs);
  // The end of the last column, by wall-clock days: a 25h fall-back day is not cut an hour short.
  const rangeToIso = toIso(shiftDays(viewStartMs, dayCount, zone));
  // Settings land after the first render — re-anchor the view when the zone or the day start
  // arrives (or the user changes either), otherwise the columns keep the pre-settings anchor.
  const prevAnchorRef = useRef(`${zone}|${dayStartMinute}`);
  useEffect(() => {
    const key = `${zone}|${dayStartMinute}`;
    if (key !== prevAnchorRef.current) {
      prevAnchorRef.current = key;
      setViewStartMs(dayAnchor(now(), zone, dayStartMinute));
    }
  }, [zone, dayStartMinute, now]);

  const [panelHidden, setPanelHidden] = useState(() => {
    try { return localStorage.getItem('nr.plannerPanelHidden') === '1'; } catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem('nr.plannerPanelHidden', panelHidden ? '1' : '0'); } catch { /* ignore */ }
  }, [panelHidden]);
  // On the compact layout the panel is a bottom sheet instead of an inline column; its
  // open/closed state is per-visit, not persisted (the desktop hide toggle stays persisted).
  const [taskSheetOpen, setTaskSheetOpen] = useState(false);
  // Dropped to a strip while a card is dragged out of the sheet, so the grid below is visible and
  // droppable. Cleared on drag end and on cancel; never persisted.
  const [sheetCollapsed, setSheetCollapsed] = useState(false);
  // Lifted so the summary card's "+N more" can switch the panel to All tasks.
  const [panelTab, setPanelTab] = useState<PanelTab>('priorities');
  const showAllTasks = () => {
    setPanelTab('tasks');
    if (compact) setTaskSheetOpen(true);
    else setPanelHidden(false);
  };

  const schedule = useScheduleQuery(rangeFromIso, rangeToIso);
  const calendar = useCalendarEventsQuery(rangeFromIso, rangeToIso);
  const preview = useSchedulePreviewQuery();
  // From now on, whatever week is shown: the list the Next-up card reads (same query).
  const upcoming = useScheduleQuery();
  const tasksQ = useTasksQuery();
  // Memoised so the fallback [] keeps one identity while loading: several memos below depend on it.
  const tasks = useMemo(() => tasksQ.data ?? [], [tasksQ.data]);
  const habitsQ = useHabitsQuery();
  const categoriesQ = useCategoriesQuery();
  const replan = useReplanMutation();
  const updateBlock = useUpdateScheduledBlockMutation();
  const deleteBlock = useDeleteScheduledBlockMutation();
  const undoNotHere = useUndoNotHereMutation();
  const toast = useToast();
  const deleteEvent = useDeleteCalendarEventMutation();
  const updateEvent = useUpdateCalendarEventMutation();
  const updateTask = useUpdateTaskMutation();
  const deleteTask = useDeleteTaskMutation();
  const createBlock = useCreateScheduledBlockMutation();
  const stopAndPause = useStopAndPause(now);
  const resumeTask = useResumeTaskMutation();
  const navigate = useNavigate();
  const [editingId, setEditingId] = useState<string | null>(null);
  const editing = tasks.find((t) => t.id === editingId) ?? null;
  // Only one drawer at a time — they share the same fixed slot on the right. The event is looked
  // up by id (like the task above) so the drawer disappears when the event is deleted elsewhere.
  const [editingEventId, setEditingEventId] = useState<string | null>(null);
  const editingEvent = (calendar.data ?? []).find((e) => e.id === editingEventId) ?? null;
  // Where an open drawer hands focus back on close (restoreTo), when its opener dies as it opens:
  // the Tasks sheet's ✎ (→ the compact Tasks-sheet toggle) or the phone detail sheet's Open task /
  // Open event (→ the tile the card described). Every other opener keeps the default: focus
  // returns to whatever was focused when it opened.
  const panelToggleRef = useRef<HTMLButtonElement>(null);
  const editReturnRef = useRef<(() => HTMLElement | null) | null>(null);
  const editRestore = useMemo((): RefObject<HTMLElement | null> => ({
    get current() { return editReturnRef.current?.() ?? null; },
  }), []);
  const openTask = (id: string, returnTo: (() => HTMLElement | null) | null = null) => {
    editReturnRef.current = returnTo;
    setEditingEventId(null);
    setEditingId(id);
  };
  const openEventDrawer = (ev: CalendarEvent, returnTo: (() => HTMLElement | null) | null = null) => {
    editReturnRef.current = returnTo;
    setEditingId(null);
    setEditingEventId(ev.id);
  };

  const onCompleteTask = (t: Task) => updateTask.mutate({ id: t.id, patch: { status: t.status === 'completed' ? 'pending' : 'completed' } });
  const onDeleteTask = (t: Task) => deleteTask.mutate(t.id, { onSuccess: () => { if (editingId === t.id) setEditingId(null); } });

  // Drag a task card from the side panel / Tasks sheet onto a day column → pinned block at the slot.
  const dragSensors = useDragToScheduleSensors();
  const [taskDrop, setTaskDrop] = useState<DayDropTarget | null>(null);
  const [draggingTaskId, setDraggingTaskId] = useState<string | null>(null);
  const draggingTask = tasks.find((t) => t.id === draggingTaskId) ?? null;
  // Armed for the duration of a card drag. See useLivePointerY for why dnd-kit's own
  // activatorEvent + delta cannot be trusted once a droppable is entered.
  const livePointerY = useLivePointerY(draggingTaskId !== null);

  const targetFrom = (e: DragMoveEvent | DragEndEvent): DayDropTarget | null => dayDropFromOver({
    overData: e.over?.data.current ?? null,
    overRect: e.over?.rect ?? null,
    // Live pointer only. There is no drag-start-frame fallback: reconstructing the pointer from
    // activatorEvent + delta is exactly the poisoned value the live listener exists to replace, so
    // "no move seen yet" must mean "no target yet" rather than a wrong one. See useLivePointerY.
    pointerY: livePointerY.current,
  });

  const onDragStart = (e: DragStartEvent) => {
    const taskId = draggedTaskId(e.active.data.current);
    setDraggingTaskId(taskId);
    if (shouldCollapseSheet({ compact, sheetOpen: taskSheetOpen, isTaskDrag: taskId !== null })) setSheetCollapsed(true);
  };
  const onDragMove = (e: DragMoveEvent) => setTaskDrop(draggedTaskId(e.active.data.current) ? targetFrom(e) : null);
  const endDrag = () => { setTaskDrop(null); setDraggingTaskId(null); setSheetCollapsed(false); };
  const onDragEnd = (e: DragEndEvent) => {
    // Decide first, clear second: `endDrag` disarms the live pointer listener, so the reading the
    // drop depends on has to be taken while the drag is still live.
    const drop = scheduleDropResult({
      activeData: e.active.data.current,
      overData: e.over?.data.current ?? null,
      overRect: e.over?.rect ?? null,
      pointerY: livePointerY.current,
      tasks,
    });
    endDrag();
    if (!drop) return;
    // Manual tracking refuses a slot that has already ended up front (the server would too, 400):
    // say why rather than send a block that cannot be kept.
    const refused = endedSlotRefusal({ endsAtMs: Date.parse(drop.endsAt), nowMs: now(), requireStartToTrack: settingsQ.data?.requireStartToTrack });
    if (refused) {
      toast.show(refused, { icon: 'warning', durationMs: WARNING_TOAST_MS });
      return;
    }
    // `drop.title` (captured by scheduleDropResult) rides along for the placeholder.
    createBlock.mutate(drop);
  };

  // Without this a screen reader hears the raw draggable id ("panel-task:cm4x8…") and dnd-kit's
  // stock instructions, which promise a space-bar lift this pointer-only surface cannot honour.
  const dragAccessibility = useMemo(() => ({
    screenReaderInstructions: POINTER_ONLY_DRAG_INSTRUCTIONS,
    announcements: makeAnnouncements(
      (id) => tasks.find((t) => panelTaskDraggableId(t.id) === id)?.title ?? null,
      (id) => {
        const i = dayIndexFromDroppableId(id);
        const day = i === null ? undefined : days[i];
        return day === undefined ? null : weekdayLabel(day, zone);
      },
    ),
  }), [tasks, days, zone]);

  // ---- Re-plan drop-in (spec §5.5) ----
  // Snapshot the block ids at the click; once the replan succeeded AND the schedule refetch it
  // triggered has landed, the ids that were not there before drop in, staggered by start. Only a
  // user's Re-plan does this — a WebSocket- or mutation-driven refetch never sets `landing`.
  const qc = useQueryClient();
  const reducedMotion = usePrefersReducedMotion();
  const rangeKey = `${rangeFromIso}|${rangeToIso}`;
  const [minSpin, setMinSpin] = useState(false);
  const [awaitingReplan, setAwaitingReplan] = useState<{ ids: Set<string>; since: number; rangeKey: string } | null>(null);
  const [landing, setLanding] = useState<ReadonlyMap<string, number> | undefined>(undefined);
  const spinTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const landTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (spinTimer.current) clearTimeout(spinTimer.current);
    if (landTimer.current) clearTimeout(landTimer.current);
  }, []);
  const startReplan = () => {
    const ids = new Set((schedule.data ?? []).map((b) => b.id));
    const key = rangeKey;
    setMinSpin(true);
    if (spinTimer.current) clearTimeout(spinTimer.current);
    spinTimer.current = setTimeout(() => { spinTimer.current = null; setMinSpin(false); }, REPLAN_MIN_SPIN_MS);
    replan.mutate(undefined, {
      onSuccess: () => {
        // The mutation's own onSuccess has just invalidated the schedule: if that refetch is in
        // flight, wait for data newer than what is cached now; if it already landed, diff at once.
        const st = qc.getQueryState(queryKeys.schedule(rangeFromIso, rangeToIso));
        setAwaitingReplan({ ids, since: st?.fetchStatus === 'fetching' ? st.dataUpdatedAt : -1, rangeKey: key });
      },
    });
  };
  useEffect(() => {
    if (!awaitingReplan) return;
    if (awaitingReplan.rangeKey !== rangeKey) { setAwaitingReplan(null); return; } // paged away meanwhile
    if (schedule.isFetching || schedule.dataUpdatedAt <= awaitingReplan.since) return;
    const data = schedule.data ?? [];
    setAwaitingReplan(null);
    if (reducedMotion) return;
    const delays = dropInDelays(newBlockIds(awaitingReplan.ids, data), data);
    if (delays.size === 0) return;
    setLanding(new Map([...delays].map(([id, ms]) => [`b:${id}`, ms])));
    if (landTimer.current) clearTimeout(landTimer.current);
    landTimer.current = setTimeout(() => { landTimer.current = null; setLanding(undefined); }, dropInDuration(delays) + 100);
  }, [awaitingReplan, rangeKey, schedule.isFetching, schedule.dataUpdatedAt, schedule.data, reducedMotion]);

  // Route-mount entrance only: the classes come off once it has played, so a panel that remounts
  // later (the side panel toggled back) does not rise again.
  const [rising, setRising] = useState(() => !reducedMotion);
  useEffect(() => {
    const t = setTimeout(() => setRising(false), RISE_TOTAL_MS);
    return () => clearTimeout(t);
  }, []);
  const rise = (i: 0 | 1 | 2 | 3) => (rising ? RISE[i] : '');

  // Block / event writes in flight from ANY surface (grid, detail card, top bar): a tile shows it is
  // saving once its write has waited ~400ms; a dropped task shows a placeholder at its slot at once.
  const pendingWrites = usePendingPlannerWrites();
  const slowTileKeys = useDelayedKeys(pendingTileKeys(pendingWrites));
  const dropPlaceholders = useMemo(() => dropPlaceholdersFrom(pendingWrites, tasks), [pendingWrites, tasks]);

  const labeledBlocks = useMemo(
    () => labelBlocksWithSubtasks(schedule.data ?? [], tasks),
    [schedule.data, tasks],
  );

  // Running = the top bar's rule (automatic tracking: any task block whose time has come). The
  // page re-renders when a block starts or ends, so the tile and the card follow the clock.
  const trackingMode = useTrackingMode();
  useRerenderAt(nextBoundaryMs(schedule.data ?? [], nowMs), nowMs);
  // A task card's "Paused until …" line leaves at the pause end (pause after Stop).
  useRerenderAt(nextPauseEndMs(tasks, nowMs), nowMs);
  const runningKeys = new Set(labeledBlocks.filter((b) => isRunningBlock(b, nowMs, trackingMode)).map((b) => `b:${b.id}`));

  // Selection (spec §5.4): `b:<id>` / `e:<id>`. Its detail card sits in the side column at md+ and
  // opens as a bottom sheet below md (owner decision 2026-12-19).
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // The selection came from the keyboard: the card takes focus (and hands it back on close).
  const [selectedByKeyboard, setSelectedByKeyboard] = useState(false);
  const selectedDetail = useMemo((): BlockDetail | null => {
    if (!selectedKey) return null;
    if (selectedKey.startsWith('b:')) {
      const b = labeledBlocks.find((x) => `b:${x.id}` === selectedKey);
      if (!b) return null;
      const cls = classifyBlock(b);
      const endMs = Date.parse(b.endsAt);
      const stopped = b.stoppedAt != null;
      return { key: selectedKey, kind: cls.kind, source: null, title: b.title, startMs: Date.parse(b.startsAt), endMs,
        pinned: cls.pinned, started: b.startedAt != null, running: isRunningBlock(b, nowMs, trackingMode), taskId: b.taskId, event: null,
        stopped, ended: b.taskId != null && endMs <= nowMs && (b.startedAt != null || trackingMode === 'automatic'), past: b.taskId != null && (stopped || endMs <= nowMs),
        future: (b.taskId != null || b.habitId != null) && Date.parse(b.startsAt) > nowMs };
    }
    const ev = (calendar.data ?? []).find((x) => `e:${x.id}` === selectedKey);
    if (!ev) return null;
    return { key: selectedKey, kind: ev.kind === 'blocked' ? 'blocked' : 'meeting', source: ev.source, title: ev.title,
      startMs: Date.parse(ev.startsAt), endMs: Date.parse(ev.endsAt), pinned: false, started: false, running: false, taskId: null, event: ev };
  }, [selectedKey, labeledBlocks, calendar.data, nowMs, trackingMode]);
  // Meetings / Movable toggles live in the md+ toolbar, so a phone always shows everything (a
  // filter saved on the desktop must not strand hidden tiles where there is no toggle).
  const { filters: savedFilters, toggle: toggleFilter } = usePlannerFilters();
  const filters = compact ? ALL_SHOWN : savedFilters;
  // A filtered-out tile cannot stay selected (its card would describe something invisible).
  useEffect(() => {
    if (selectedDetail && isFilteredOut(selectedDetail.kind, filters)) setSelectedKey(null);
  }, [selectedDetail, filters]);
  // The selected block left the data (deleted, paged away, replanned out): drop the selection.
  useEffect(() => {
    if (selectedKey && !selectedDetail && !schedule.isFetching && !calendar.isFetching) setSelectedKey(null);
  }, [selectedKey, selectedDetail, schedule.isFetching, calendar.isFetching]);
  // The phone detail sheet hands focus back to the tile it described, or to the grid once that
  // tile is gone (deleted, replanned away). Read at close, so it follows the last selection.
  const lastSelectedKeyRef = useRef<string | null>(null);
  useEffect(() => { if (selectedKey) lastSelectedKeyRef.current = selectedKey; }, [selectedKey]);
  const cardSheetRestore = useMemo((): RefObject<HTMLElement | null> => ({
    get current() {
      const key = lastSelectedKeyRef.current;
      return (key ? tileBodyOf(key) : null) ?? gridRef.current;
    },
  }), [gridRef]);
  const closeDetail = () => {
    const key = selectedKey;
    const focusInCard = document.activeElement?.closest('[data-testid="block-detail-card"]') != null;
    setSelectedKey(null);
    // Back to the block the card described, when the card held focus.
    if (key && focusInCard) tileBodyOf(key)?.focus();
  };
  // The card's block is being removed: its tile is about to go (the optimistic removal lands after
  // this commit), so the phone sheet hands focus to the grid rather than to the doomed tile.
  const closeDetailForRemoval = () => {
    lastSelectedKeyRef.current = null;
    setSelectedKey(null);
  };
  // The layout turned compact (a tablet rotated, a window narrowed) while a drawer is open: the
  // drawer becomes a sheet, and the md+ selection must not pop up as a second sheet beneath it.
  useEffect(() => {
    if (compact && (editingId !== null || editingEventId !== null)) setSelectedKey(null);
  }, [compact, editingId, editingEventId]);
  // Escape deselects — unless something above the planner (a dialog, a sheet, the create popover)
  // owns that Escape.
  useEffect(() => {
    if (!selectedKey) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (isOverlayOpen()) return;
      closeDetail();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });

  // Build accent map: taskId → hex color (only for tasks whose category has a non-null color)
  const accents = useMemo<Record<string, string>>(() => {
    const cats = categoriesQ.data ?? [];
    const colorById = new Map(cats.filter((c) => c.color).map((c) => [c.id, c.color!]));
    const result: Record<string, string> = {};
    for (const task of tasks) {
      const color = task.categoryId ? colorById.get(task.categoryId) : undefined;
      if (color !== undefined) result[task.id] = color;
    }
    return result;
  }, [tasks, categoriesQ.data]);

  // The preview query lives under the ['schedule'] root, so every replan / ws schedule event
  // invalidates it too — the banner clears itself once everything fits again.
  const unscheduledEntries = useMemo(
    () => summarizeUnscheduled(preview.data?.unscheduled, tasksQ.data, habitsQ.data),
    [preview.data, tasksQ.data, habitsQ.data],
  );

  const isLoading = schedule.isLoading || calendar.isLoading || preview.isLoading || tasksQ.isLoading;
  const rangedLoading = schedule.isLoading || calendar.isLoading;
  // The error card replaces the planner only when there is nothing to show: the days have never
  // loaded on this visit. After that a failure keeps everything in place (the grid, an open drawer
  // with typed text, a held drag) under a note; days paged to and never loaded show an empty grid
  // with their own note, so its arrows still lead back.
  const [everLoaded, setEverLoaded] = useState(false);
  if (!everLoaded && schedule.data && calendar.data) setEverLoaded(true);
  const daysFailed = schedule.isLoadingError || calendar.isLoadingError;
  const showErrorCard = daysFailed && !everLoaded;
  const scheduleFailed = schedule.isError || calendar.isError || preview.isError;
  const tasksFailed = tasksQ.isError;
  const isError = scheduleFailed || tasksFailed;
  // One note whatever failed: its Retry asks for all of it.
  const failedText = scheduleFailed
    ? `Couldn't ${daysFailed ? 'load these days' : 'refresh the schedule'}${tasksFailed ? ' or your tasks' : ''}.`
    : `Couldn't ${tasksQ.data ? 'refresh' : 'load'} your tasks.`;

  // Retry asks again for everything on screen that failed, not only the four above: the habits
  // and settings go down with them, and nothing else would refetch them.
  const retryRef = useRef<HTMLButtonElement>(null);
  const retriedRef = useRef(false);
  const retry = () => {
    retriedRef.current = true;
    void qc.refetchQueries({ type: 'active', predicate: (q) => q.state.status === 'error' });
  };
  // Retry takes its own button away (the card gives way to the grid, the note leaves): put focus on
  // the grid, or on the card's button if it fails again, rather than leaving it on <body>.
  useEffect(() => {
    if (!retriedRef.current) return;
    if (document.activeElement === document.body) (showErrorCard ? retryRef.current : gridRef.current)?.focus();
    if (!isError && !isLoading) retriedRef.current = false;
  }, [isError, showErrorCard, isLoading, gridRef]);

  const panelProps = {
    tasks,
    unknown: tasksQ.data ? undefined : tasksFailed ? 'failed' as const : 'loading' as const,
    preview: preview.data,
    rows: upcoming.data,
    nowMs,
    zone,
    coarse,
    tab: panelTab,
    onTabChange: setPanelTab,
    onComplete: onCompleteTask,
    // Compact: the Tasks sheet and the drawer are both z-50 modal sheets, and two stacked sheets
    // would trap focus in the wrong one — close the sheet as we hand over.
    onEdit: (t: Task) => {
      // Compact: the drawer's Sheet would record the ✎ inside the Tasks sheet we are about to
      // unmount as the element to return focus to — a detached node fails the Sheet's isConnected
      // guard, so closing the drawer would strand focus on <body>. It returns focus to the toggle,
      // which outlives both sheets, instead (editRestore).
      if (compact) setTaskSheetOpen(false);
      openTask(t.id, compact ? () => panelToggleRef.current : null);
    },
    onDelete: onDeleteTask,
    // Pause after Stop: Resume puts the rest of the task back in the plan now.
    onResume: (t: Task) => resumeTask.mutate(t.id),
    resumingId: resumeTask.isPending ? resumeTask.variables ?? null : null,
  };

  // A tile drag, resize or keyboard move. Manual tracking refuses up front a move that leaves an
  // un-started task block ending at or before now (the server would too, 400): the GET sweep would
  // discard it. Started blocks, habit blocks and automatic tracking are not affected. `false` sends
  // the tile straight back (WeekGrid).
  const commitBlock = (id: string, patch: UpdateScheduledBlockInput): false | void => {
    const b = labeledBlocks.find((x) => x.id === id);
    if (b && b.taskId != null && b.startedAt == null && patch.endsAt) {
      const refused = endedSlotRefusal({ endsAtMs: Date.parse(patch.endsAt), nowMs: now(), requireStartToTrack: settingsQ.data?.requireStartToTrack });
      if (refused) {
        toast.show(refused, { icon: 'warning', durationMs: WARNING_TOAST_MS });
        return false;
      }
    }
    updateBlock.mutate({ id, patch });
  };

  // Decision 2026-11-30: deleting a PAST (or stopped) task block removes it from the record (its time
  // is planned again), so it asks first; a block still to come is deleted at once (a running one has no ×).
  const [removeBlockId, setRemoveBlockId] = useState<string | null>(null);
  // Focus after the dialog: back to the control that opened it while it still exists (Cancel);
  // once the removal took it away with the tile or the card, the planner grid (review B, a11y).
  const removeOpenerRef = useRef<HTMLElement | null>(null);
  const removeRestore = useMemo((): RefObject<HTMLElement | null> => ({
    get current() {
      const opener = removeOpenerRef.current;
      return opener && opener.isConnected ? opener : gridRef.current;
    },
  }), [gridRef]);
  const removeBlock = removeBlockId ? labeledBlocks.find((b) => b.id === removeBlockId) ?? null : null;
  const requestDeleteBlock = (id: string): 'asked' | 'deleted' => {
    const b = labeledBlocks.find((x) => x.id === id);
    if (b && b.taskId != null && (b.stoppedAt != null || Date.parse(b.endsAt) <= nowMs)) {
      removeOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setRemoveBlockId(id);
      return 'asked';
    }
    if (b && (b.taskId != null || b.habitId != null) && Date.parse(b.startsAt) > nowMs) {
      // "Not here" (2026-12-01): no confirmation — the server remembers the slot (under the block's
      // id) and plans the time elsewhere; Undo forgets it and re-plans.
      deleteBlock.mutate(id, {
        onSuccess: () => toast.show('Moved elsewhere', {
          durationMs: NOT_HERE_TOAST_MS,
          action: {
            label: 'Undo',
            // A failed Undo must not look like it worked (404: no marker was saved, or it was dropped).
            onClick: () => undoNotHere.mutate(id, { onError: () => toast.show(UNDO_FAILED_TEXT, { icon: 'warning', durationMs: WARNING_TOAST_MS }) }),
          },
        }),
      });
      return 'deleted';
    }
    deleteBlock.mutate(id);
    return 'deleted';
  };
  const confirmRemove = removeBlockId ? (
    <ConfirmDialog
      title="Remove from record?"
      message={`"${removeBlock?.title ?? 'This block'}" will no longer count as time done, and that time is planned again.`}
      confirmLabel="Remove from record"
      onConfirm={() => {
        deleteBlock.mutate(removeBlockId);
        if (selectedKey === `b:${removeBlockId}`) closeDetailForRemoval();
        setRemoveBlockId(null);
      }}
      onCancel={() => setRemoveBlockId(null)}
      restoreTo={removeRestore}
    />
  ) : null;

  // A Google meeting's delete removes it from the user's Google Calendar — irreversible, and if
  // they organised it, cancelled for the other attendees — so the tile × and the card ask first
  // (review 2026-12-19). App events and blocked time delete at once, as before.
  const [removeEventId, setRemoveEventId] = useState<string | null>(null);
  const removeEvent = removeEventId ? (calendar.data ?? []).find((e) => e.id === removeEventId) ?? null : null;
  const requestDeleteEvent = (id: string): 'asked' | 'deleted' => {
    const ev = (calendar.data ?? []).find((e) => e.id === id);
    if (ev?.source === 'google') {
      removeOpenerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setRemoveEventId(id);
      return 'asked';
    }
    deleteEvent.mutate(id);
    return 'deleted';
  };
  const confirmRemoveEvent = removeEventId ? (
    <ConfirmDialog
      title="Delete from Google Calendar?"
      message={`"${removeEvent?.title ?? 'This event'}" will be deleted from your Google Calendar. If you organised it, this also cancels it for the other attendees.`}
      confirmLabel="Delete from Google Calendar"
      onConfirm={() => {
        deleteEvent.mutate(removeEventId);
        if (selectedKey === `e:${removeEventId}`) closeDetailForRemoval();
        setRemoveEventId(null);
      }}
      onCancel={() => setRemoveEventId(null)}
      restoreTo={removeRestore}
    />
  ) : null;

  const selectedTask = selectedDetail?.taskId ? tasks.find((t) => t.id === selectedDetail.taskId) ?? null : null;
  const selectedBlockId = selectedDetail && !selectedDetail.event ? selectedDetail.key.slice(2) : null;
  const selectedBlock = selectedBlockId ? labeledBlocks.find((b) => b.id === selectedBlockId) ?? null : null;
  const detailCard = selectedDetail ? (
    <BlockDetailCard
      detail={selectedDetail}
      inSheet={compact}
      zone={zone}
      task={selectedTask}
      autoFocus={selectedByKeyboard}
      onClose={closeDetail}
      // Phones: the card is a sheet and so is the drawer — two stacked sheets would trap focus in
      // the wrong one, so the card closes as it hands over, and the drawer returns focus to the tile.
      onOpenTask={(id) => {
        if (!compact) { openTask(id); return; }
        const key = selectedDetail.key;
        setSelectedKey(null);
        openTask(id, () => tileBodyOf(key) ?? gridRef.current);
      }}
      onOpenEvent={(ev) => {
        if (!compact) { openEventDrawer(ev); return; }
        const key = selectedDetail.key;
        setSelectedKey(null);
        openEventDrawer(ev, () => tileBodyOf(key) ?? gridRef.current);
      }}
      onOpenHabits={() => navigate('/habits')}
      onUnpin={selectedBlockId ? () => updateBlock.mutate({ id: selectedBlockId, patch: { pinned: false } }) : undefined}
      onStop={selectedBlock ? () => stopAndPause(selectedBlock) : undefined}
      onDelete={() => {
        // A past task block (Remove from record) and a Google meeting ask first; the card closes
        // once the removal is confirmed.
        if (selectedBlockId) {
          if (requestDeleteBlock(selectedBlockId) === 'asked') return;
        } else if (selectedDetail.event) {
          if (requestDeleteEvent(selectedDetail.event.id) === 'asked') return;
        }
        closeDetailForRemoval();
      }}
    />
  ) : null;

  // Only after the last hook: returning before one crashed the page (React #300).
  if (showErrorCard) {
    return (
      <div className={compact ? 'p-2' : 'px-1'}>
        <div role="alert" className="glass flex flex-wrap items-center gap-3 rounded-panel px-4 py-3 text-[14px]">
          <span className="text-danger">Couldn't load the schedule.</span>
          <button ref={retryRef} type="button" onClick={retry} className="btn-glass h-9 rounded-pill px-4 text-[13px] font-medium">Retry</button>
        </div>
      </div>
    );
  }

  // `h-full` hands the shell's content height down the flex chain so the hours-scroll can size
  // itself from real layout instead of a hard-coded chrome constant. AppShell's shell-content
  // already reserves the fixed tab bar in its padding, so nothing here has to know about it.
  return (
    <DndContext
      sensors={dragSensors}
      accessibility={dragAccessibility}
      collisionDetection={pointerFirstCollision}
      onDragStart={onDragStart}
      onDragMove={onDragMove}
      onDragEnd={onDragEnd}
      onDragCancel={endDrag}
    >
    <div className={`flex h-full min-h-0 flex-col ${compact ? 'gap-2 p-2' : 'gap-5 px-1 pb-1'}`}>
      {/* Summary row: same split as the grid/panel row below (the Next-up card is the panel's width).
          Compact: the summary card only — the mobile top bar carries Now/Next. */}
      <div data-testid="planner-summary" className={`flex shrink-0 ${compact ? 'flex-col' : 'gap-5'}`}>
        <UnscheduledCard
          className={`min-w-0 flex-1 ${rise(0)}`}
          entries={unscheduledEntries}
          unknown={preview.data ? undefined : preview.isError ? 'failed' : 'loading'}
          compact={compact}
          onReplan={startReplan}
          replanPending={replan.isPending || minSpin}
          onShowAll={showAllTasks}
        />
        {!compact && <NextUpCard now={now} className={`w-[330px] shrink-0 ${rise(1)}`} />}
      </div>
      {/* "Skipped (n)": the "not here" slots still ahead, each undoable after the toast has gone. */}
      <SkippedSlots now={now} zone={zone} onEmptied={() => gridRef.current?.focus()} className={compact ? '' : '-mt-2'} />
      {replan.isError && <p className="-mt-2 shrink-0 px-1 text-[13px] text-danger">Re-plan failed. Try again.</p>}
      {/* Planned without Google (it could not be reached): the plan is saved here; say so calmly. */}
      {replan.isSuccess && replan.data?.googleDeferred && <GoogleUnreachableLine testId="replan-google-deferred" className="-mt-2 px-1" />}
    <div className={`flex min-h-0 flex-1 ${compact ? 'gap-2' : 'gap-5'}`}>
      {/* tabIndex -1: a programmatic focus target (after "Remove from record" took the opener away). */}
      <div ref={gridRef} tabIndex={-1} data-testid="planner-grid-pane" className={`relative flex min-h-0 min-w-0 flex-1 flex-col outline-none ${rise(2)}`}>
        {/* Panel hidden: the card floats over the grid instead of taking a column — narrowing the
            grid would change the day count and could page the selected block out of view. */}
        {!compact && panelHidden && detailCard && (
          <div className="absolute bottom-4 right-4 z-20 w-[330px] rounded-panel shadow-lift">{detailCard}</div>
        )}
        {/* Floats over the grid instead of pushing it down: a drag's drop rects are measured when it
            starts, so a grid that moved mid-drag would drop the card at the wrong time. Always
            mounted, so its text is announced when it appears. */}
        <div
          data-testid="planner-refresh-note"
          role="status"
          // An open drawer closes on a press outside it; Retry must not throw away what was typed there.
          onPointerDown={(e) => e.stopPropagation()}
          className="absolute bottom-4 left-4 z-20 text-[13px] text-fg-2"
        >
          {isError && (
            <div className="glass-dialog flex items-center gap-3 rounded-card py-2 pl-4 pr-2">
              {failedText}
              <button type="button" onClick={retry} className="btn-glass rounded-pill px-3 py-1.5 font-medium text-fg coarse:py-2.5">Retry</button>
            </div>
          )}
        </div>
        {rangedLoading && <div className="shrink-0 p-2 text-sm text-fg-2">Loading your days…</div>}
        <WeekGrid
          days={days}
          nowMs={nowMs}
          weekLabel={rangeLabel(days, zone)}
          // Tiles appear together once BOTH ranged queries have loaded: a set painted early would
          // restart from opacity 0 when the entrance starts.
          blocks={rangedLoading ? NO_BLOCKS : labeledBlocks}
          events={rangedLoading ? NO_EVENTS : calendar.data ?? NO_EVENTS}
          onPrev={() => setViewStartMs((ms) => shiftDays(ms, -dayCount, zone))}
          onNext={() => setViewStartMs((ms) => shiftDays(ms, dayCount, zone))}
          onToday={() => setViewStartMs(dayAnchor(now(), zone, dayStartMinute))}
          zone={zone}
          dayStartMinute={dayStartMinute}
          onCommit={commitBlock}
          onDeleteBlock={(id) => { requestDeleteBlock(id); }}
          onCommitEvent={(id, patch) => updateEvent.mutate({ id, ...patch })}
          onDeleteEvent={(id) => { requestDeleteEvent(id); }}
          taskDrop={taskDrop}
          selectedKey={selectedKey}
          onSelect={(key, { keyboard }) => {
            // A second finger tapping a tile mid task drag must not open the card over the drag.
            if (draggingTaskId !== null) return;
            setSelectedKey(key);
            setSelectedByKeyboard(keyboard);
          }}
          filters={filters}
          onToggleFilter={toggleFilter}
          landing={landing}
          // First load and each page of days pop in; a refetch of the same range does not.
          // (The tiles only depend on the two ranged queries, not on the unranged preview.)
          entranceKey={rangedLoading ? null : rangeKey}
          pendingKeys={slowTileKeys}
          runningKeys={runningKeys}
          dropPlaceholders={dropPlaceholders}
          accents={accents}
          compact={compact}
          coarse={coarse}
          // Compact: the toggle reflects the sheet, so `panelHidden` (its aria-expanded source)
          // must track the sheet rather than the persisted desktop hide flag.
          panelHidden={compact ? !taskSheetOpen : panelHidden}
          noteOverlay={isError}
          onTogglePanel={() => (compact ? setTaskSheetOpen((o) => !o) : setPanelHidden((h) => !h))}
          panelToggleRef={panelToggleRef}
        />
      </div>
      {/* Below md the panel never renders inline — it becomes the bottom sheet below. */}
      {/* Side column: the detail card atop the task panel. */}
      {!compact && !panelHidden && (
        <div data-testid="planner-side-column" className={`flex min-h-0 w-[330px] shrink-0 flex-col gap-5 ${rise(3)}`}>
          {detailCard}
          <PlannerTaskPanel {...panelProps} />
        </div>
      )}
    </div>
      {/* Phones: a tap on a tile opens its detail card as a bottom sheet (owner decision 2026-12-19). */}
      {/* Never under an open drawer (a tablet rotated to portrait with one open): it would mount
          beneath it and pull focus out of it. */}
      {compact && detailCard && !editing && !editingEvent && (
        // guardGhostClicks: it opens on the tile tap's pointerup, and that tap's trailing click must
        // not land on Delete or the backdrop (review 2026-12-19, I1).
        <Sheet label="Block details" onClose={closeDetail} fitContent scrollBody guardGhostClicks restoreTo={cardSheetRestore}>
          {detailCard}
        </Sheet>
      )}
      {compact && taskSheetOpen && (
        <Sheet label="Tasks" onClose={() => setTaskSheetOpen(false)} collapsed={sheetCollapsed}>
          <PlannerTaskPanel {...panelProps} compact />
        </Sheet>
      )}
      {editing && (
        <DrawerHost compact={compact} label="Edit task" onClose={() => setEditingId(null)} desktopClass={DRAWER_DESKTOP_CLASS} restoreTo={editRestore}>
          {/* Keyed by id: the drawer seeds its form once at mount, so switching the edited task
              while it stays mounted (the card's Open task for another block, keyboard Edit) must remount it. */}
          <TaskDrawer
            key={editing.id}
            task={editing} zone={zone} compact={compact} saving={updateTask.isPending}
            error={updateTask.error instanceof ApiError ? { message: saveErrorText(updateTask.error) } : null}
            onSave={(patch) => updateTask.mutate({ id: editing.id, patch }, { onSuccess: () => setEditingId(null) })}
            onCancel={() => setEditingId(null)}
          />
        </DrawerHost>
      )}
      {editingEvent && (
        <DrawerHost compact={compact} label="Edit event" onClose={() => setEditingEventId(null)} desktopClass={DRAWER_DESKTOP_CLASS} restoreTo={editRestore}>
          {/* Key on the event's times: a background refetch (or a drag) that moves the event
              remounts the drawer so its fields re-seed instead of holding stale values. */}
          <EventDrawer
            key={`${editingEvent.id}:${editingEvent.startsAt}:${editingEvent.endsAt}`}
            event={editingEvent} compact={compact} zone={zone} onClose={() => setEditingEventId(null)}
          />
        </DrawerHost>
      )}
    </div>
    <DragOverlay>
      {draggingTask ? (
        <div
          data-testid="schedule-drag-overlay"
          // Glass card tilted like a picked-up tile; the accent ring says "drop me on the grid".
          className="glass-dialog rotate-[-1.5deg] rounded-card px-3.5 py-2.5 text-[14px] font-medium text-fg shadow-lift ring-[1.5px] ring-accent/70"
        >
          {draggingTask.title}
        </div>
      ) : null}
    </DragOverlay>
    {confirmRemove}
    {confirmRemoveEvent}
    </DndContext>
  );
}
