import { useState } from 'react';
import type { Habit, HabitStatus, UpdateHabitInput } from '../../api/types';
import { DurationStepper } from '../components/DurationStepper';
import { DrawerPanel } from '../components/DrawerPanel';
import { FormField } from '../components/FormField';
import { PrimaryButton, SecondaryButton } from '../components/Buttons';
import { FIELD_CONTROL, FIELD_ERROR, FULL_ROW } from '../components/formStyles';
import { useFormState } from '../components/useFormState';
import { PriorityPicker } from '../components/PriorityPicker';
import { MAX_HABIT_CHUNK_MS, MAX_HABIT_PER_PERIOD, MAX_TITLE_LENGTH, TITLE_STORED_TOO_LONG } from '../lib/limits';
import { plannedPerWeek } from './habitSummary';
import { type HabitFormState, toFormState, validateHabitForm, toUpdateInput, storedHabitOverLimit, withoutUnchangedOverLimit } from './habitForm';

const DAY_LABELS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const STATUSES: HabitStatus[] = ['active', 'paused'];
const DAY_BTN = 'h-7 w-7 rounded-full border text-[11px] font-semibold transition-colors coarse:h-10 coarse:w-10';
const DAY_ON = 'border-accent bg-accent text-on-accent';
const DAY_OFF = 'border-fg/15 text-fg-2 hover:text-fg';

export interface HabitDrawerProps {
  habit: Habit;
  onSave: (patch: UpdateHabitInput) => void;
  onCancel: () => void;
  saving?: boolean;
  /** The failed save's text (see saveErrorText). */
  error?: { message: string } | null;
  /** Hosted in a full-screen Sheet below md: drop the 440px panel chrome and the self-dismiss. */
  compact?: boolean;
}

export function HabitDrawer({ habit, onSave, onCancel, saving = false, error = null, compact = false }: HabitDrawerProps) {
  const [form, set, setForm] = useFormState<HabitFormState>(() => toFormState(habit));
  // The values as loaded: ones held past a limit are kept (and not sent) until edited.
  const [stored] = useState(() => toFormState(habit));
  const { ok, errors } = validateHabitForm(form, stored);
  const over = storedHabitOverLimit(form, stored);
  const planned = plannedPerWeek(form);
  const toggleDay = (d: number) =>
    setForm((f) => ({ ...f, eligibleDays: f.eligibleDays.includes(d) ? f.eligibleDays.filter((x) => x !== d) : [...f.eligibleDays, d] }));

  return (
    <DrawerPanel
      testId="habit-drawer"
      title="Edit habit"
      compact={compact}
      onDismiss={onCancel}
      error={error}
      actions={(
        <>
          <PrimaryButton data-testid="save" disabled={!ok || saving} onClick={() => { if (ok) onSave(withoutUnchangedOverLimit(toUpdateInput(form), form, stored)); }}>Save</PrimaryButton>
          <SecondaryButton onClick={onCancel}>Cancel</SecondaryButton>
        </>
      )}
    >
      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
        <FormField className={FULL_ROW} label="Title" error={errors.title} errorTestId="err-title" hint={over.title ? TITLE_STORED_TOO_LONG : undefined} hintTestId="hint-title">
          <input className={FIELD_CONTROL} maxLength={MAX_TITLE_LENGTH} value={form.title} onChange={(e) => set('title', e.target.value)} />
        </FormField>

        {/* Row: Chunk duration | Times per period */}
        <FormField label="Chunk" error={errors.chunkMs} errorTestId="err-chunkMs" hint={over.chunkMs ? 'Outside 5 min–24 hours. Change it to save a new length.' : undefined} hintTestId="hint-chunkMs">
          <DurationStepper label="chunk" size={22} maxMs={MAX_HABIT_CHUNK_MS} valueMs={form.chunkMs} onChange={(ms) => set('chunkMs', ms)} />
        </FormField>
        <FormField
          label="Times per week" error={errors.perPeriod} errorTestId="err-perPeriod" hintTestId="hint-perPeriod"
          hint={over.perPeriod ? `Planned as ${planned} ${planned === 1 ? 'time' : 'times'} a week. Lower this to save a new value.` : undefined}
        >
          <input type="number" min={1} max={MAX_HABIT_PER_PERIOD} step={1} aria-label="Times per week" className={`${FIELD_CONTROL} appearance-none`} value={form.perPeriod} onChange={(e) => set('perPeriod', Number(e.target.value))} />
        </FormField>

        {/* Row: Priority | Status — the four levels tasks use (1 critical .. 4 low) */}
        <FormField label="Priority" hint={over.priority ? `Saved as ${form.priority}, outside 1–4. Pick a priority to change it.` : undefined} hintTestId="hint-priority">
          <PriorityPicker value={form.priority} onChange={(p) => set('priority', p)} />
        </FormField>
        <FormField label="Status">
          <select className={`${FIELD_CONTROL} appearance-none capitalize`} value={form.status} onChange={(e) => set('status', e.target.value as HabitStatus)}>
            {STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </FormField>

        {/* Row: Preferred from | to */}
        <FormField label="Preferred from">
          <input type="time" className={FIELD_CONTROL} value={form.preferredStart} onChange={(e) => set('preferredStart', e.target.value)} />
        </FormField>
        <FormField label="to">
          <input type="time" className={FIELD_CONTROL} value={form.preferredEnd} onChange={(e) => set('preferredEnd', e.target.value)} />
        </FormField>
        {errors.preferredEnd && <p data-testid="err-preferredEnd" className={`${FULL_ROW} ${FIELD_ERROR}`}>{errors.preferredEnd}</p>}

        <FormField className={FULL_ROW} label="Eligible days" error={errors.eligibleDays} errorTestId="err-eligibleDays" hint={over.eligibleDays ? 'Saved with a repeated day. Toggle a day to save new days.' : undefined} hintTestId="hint-eligibleDays">
          <div className="flex gap-1.5 pt-0.5">
            {DAY_LABELS.map((lbl, d) => (
              // Coarse: 7 × 40px + 6 × 6px gaps = 316px, inside a 390px sheet's content box.
              <button
                key={d}
                type="button"
                data-testid={`day-${d}`}
                aria-label={DAY_NAMES[d]}
                aria-pressed={form.eligibleDays.includes(d)}
                onClick={() => toggleDay(d)}
                className={`${DAY_BTN} ${form.eligibleDays.includes(d) ? DAY_ON : DAY_OFF}`}
              >
                {lbl}
              </button>
            ))}
          </div>
        </FormField>
      </div>
    </DrawerPanel>
  );
}
