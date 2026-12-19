import { useMemo, useRef, useState } from 'react';
import type { SettingsInput } from '../../api/types';
import { DurationStepper } from '../components/DurationStepper';
import { FieldBox } from '../components/FieldBox';
import { PrimaryButton } from '../components/Buttons';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { FIELD_ERROR } from '../components/formStyles';
import { CAPS_LABEL, CHECKBOX, INPUT } from '../forms/controls';
import { minutesToHHMM, hhmmToMinutes } from '../lib/duration';
import {
  type SettingsFormState, MAX_HORIZON_DAYS, validateSettingsForm, toSettingsInput, supportedTimezones, defaultChunkOverLimit,
} from './settingsForm';
import { MAX_CHUNK_MS } from '../lib/limits';
import { type DayState, daysToWindows, patchDay, weeklyHoursLabel, weeklyHoursTotal } from './weeklyHours';
import { WeeklyHoursEditor } from './WeeklyHoursEditor';

const CARD_CLS = 'glass flex min-w-0 flex-col gap-3.5 rounded-panel px-[22px] py-5';
/** Prototype `.ctl`: the recessed control inside a field box. */
const CTL = `${INPUT} h-10 rounded-input px-3 text-[16px] tabular-nums`;

/** Switching manual tracking on keeps the history but stops it counting (server spec §7, §8). */
export const REQUIRE_START_CONFIRM_TEXT = 'Time tracked automatically so far is kept on the calendar but will no longer count as time spent while Require Start is on.';

export interface SettingsFormProps {
  initial: SettingsFormState;
  /** `onSaved` once the server confirmed THIS input: it becomes the "Unsaved changes" baseline. */
  onSave: (input: SettingsInput, onSaved: () => void) => void;
  saving?: boolean;
  /** The failed save's text (server message, or the no-response line — see saveErrorText). */
  error?: { message: string } | null;
  justSaved?: boolean;
  timezones?: string[];
  /**
   * No settings row yet (first-time setup; `initial` is the defaults): nothing has been tracked,
   * so turning Require Start on asks nothing until a save has created the row.
   */
  firstTime?: boolean;
}

export function SettingsForm({ initial, onSave, saving = false, error = null, justSaved = false, timezones, firstTime = false }: SettingsFormProps) {
  const [form, setForm] = useState<SettingsFormState>(() => initial);
  // What the server holds: the loaded settings, then whatever a save confirmed (normalised through
  // the payload, so equivalent forms compare equal). Like Buffers: "Saved" shows only while the
  // form still matches it — a mutation that succeeded earlier says nothing about later edits.
  const [baseline, setBaseline] = useState(() => JSON.stringify(toSettingsInput(initial)));
  const saved = JSON.parse(baseline) as SettingsInput;
  const savedHorizonDays = saved.horizonDays;
  const { ok, errors } = validateSettingsForm(form, savedHorizonDays, saved);
  // A horizon stored before the 90-day cap, still unedited: planning uses 90 (server/core cap).
  const horizonCapped = savedHorizonDays !== undefined && savedHorizonDays > MAX_HORIZON_DAYS && form.horizonDays === savedHorizonDays;
  const dirty = JSON.stringify(toSettingsInput(form)) !== baseline;
  const [rowExists, setRowExists] = useState(!firstTime);
  // A default chunk stored outside the server's limits, still unedited: kept, and not sent.
  const chunkKept = (key: 'defaultMinChunkMs' | 'defaultMaxChunkMs') =>
    rowExists && form[key] === saved[key] && defaultChunkOverLimit(key, saved[key]);
  const commit = (input: SettingsInput) => {
    const snap = JSON.stringify(input);
    // An unchanged horizon is left out of the PATCH (like the buffers): a value stored before the
    // cap would be refused, and the server keeps it anyway. A first save (PUT) sends everything.
    // So is a default chunk stored outside its limits (5 min–7 days) and still unedited.
    const { horizonDays, ...rest } = input;
    const sent: Partial<SettingsInput> = rowExists && horizonDays === savedHorizonDays ? rest : { ...input };
    if (chunkKept('defaultMinChunkMs')) delete sent.defaultMinChunkMs;
    if (chunkKept('defaultMaxChunkMs')) delete sent.defaultMaxChunkMs;
    // Only ever partial when the row exists, i.e. on the PATCH path (useSaveSettingsMutation).
    onSave(sent as SettingsInput, () => { setBaseline(snap); setRowExists(true); });
  };
  // Off → on (against what the server holds, not the form's first state) asks first.
  const [confirmOn, setConfirmOn] = useState<SettingsInput | null>(null);
  // Taken from the click itself, like NewTaskModal's opener: focus returns there on close.
  const saveButtonRef = useRef<HTMLElement | null>(null);
  const save = () => {
    if (!ok) return;
    const input = toSettingsInput(form);
    const savedRequireStart = (JSON.parse(baseline) as SettingsInput).requireStartToTrack === true;
    if (rowExists && input.requireStartToTrack === true && !savedRequireStart) { setConfirmOn(input); return; }
    commit(input);
  };
  const confirmRequireStart = () => {
    const input = confirmOn;
    setConfirmOn(null);
    if (input) commit(input);
  };
  // Cancel turns the toggle back off; any other edit stays (and stays "Unsaved changes").
  const cancelRequireStart = () => {
    setConfirmOn(null);
    setForm((f) => ({ ...f, requireStartToTrack: false }));
  };
  const zones = useMemo(() => timezones ?? supportedTimezones(), [timezones]);
  const zoneOptions = zones.includes(form.timezone) ? zones : [form.timezone, ...zones];

  const setDay = (weekday: number, patch: Partial<DayState>) =>
    setForm((f) => ({ ...f, days: patchDay(f.days, weekday, patch) }));

  const errCls = FIELD_ERROR;
  const weekly = weeklyHoursLabel(weeklyHoursTotal(daysToWindows(form.days)));

  return (
    <div data-testid="settings-form" className="flex flex-col gap-5">
      <div className="grid grid-cols-1 items-start gap-5 lg:grid-cols-2">
        {/* Working hours */}
        <section aria-labelledby="settings-hours" className={CARD_CLS}>
          <div className="flex items-baseline justify-between gap-3">
            <h2 id="settings-hours" className={CAPS_LABEL}>Working hours</h2>
            <span data-testid="weekly-total" className="text-[14px] text-fg-2">{weekly}</span>
          </div>
          <WeeklyHoursEditor days={form.days} onChange={setDay} errors={errors.days} />
        </section>

        <div className="flex flex-col gap-5">
          {/* Timezone */}
          <section aria-labelledby="settings-tz" className={CARD_CLS}>
            <h2 id="settings-tz" className={CAPS_LABEL}>Timezone</h2>
            <FieldBox label="Timezone">
              <select
                data-testid="timezone"
                aria-label="Timezone"
                className={`${CTL} w-full`}
                value={form.timezone}
                onChange={(e) => setForm((f) => ({ ...f, timezone: e.target.value }))}
              >
                {zoneOptions.map((z) => <option key={z} value={z}>{z}</option>)}
              </select>
            </FieldBox>
            {errors.timezone && <p data-testid="err-timezone" className={errCls}>{errors.timezone}</p>}
          </section>

          {/* Planner day boundary — display only, scheduling keeps the midnight boundary */}
          <section aria-labelledby="settings-planner" className={CARD_CLS}>
            <h2 id="settings-planner" className={CAPS_LABEL}>Planner</h2>
            <FieldBox label="Day starts at">
              <input
                type="time"
                data-testid="day-start"
                aria-label="Day starts at"
                className={`${CTL} w-full max-w-[220px]`}
                // Cleared → NaN (not 0): the validator then flags it instead of saving midnight.
                value={Number.isFinite(form.dayStartMinute ?? 0) ? minutesToHHMM(form.dayStartMinute ?? 0) : ''}
                onChange={(e) => setForm((f) => ({ ...f, dayStartMinute: e.target.value ? hhmmToMinutes(e.target.value) : Number.NaN }))}
              />
            </FieldBox>
            <p className="text-[13px] leading-relaxed text-fg-2">Each planner column runs from this time to the same time the next day. Set 03:00 and late-night work stays on the previous day.</p>
            {errors.dayStartMinute && <p data-testid="err-dayStartMinute" className={errCls}>{errors.dayStartMinute}</p>}
          </section>
        </div>
      </div>

      {/* Scheduling */}
      <section aria-labelledby="settings-scheduling" className={CARD_CLS}>
        <h2 id="settings-scheduling" className={CAPS_LABEL}>Scheduling</h2>
        <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-3">
          <div className="flex min-w-0">
            <FieldBox label="Planning horizon">
              <div className="flex items-center gap-3.5">
                <input
                  type="number"
                  data-testid="horizon"
                  aria-label="Planning horizon (days)"
                  aria-invalid={errors.horizonDays ? true : undefined}
                  aria-describedby={errors.horizonDays ? 'err-horizonDays' : horizonCapped ? 'horizon-capped-hint' : undefined}
                  min={1}
                  max={MAX_HORIZON_DAYS}
                  step={1}
                  className={`${CTL} w-[124px] text-[26px] font-light`}
                  value={form.horizonDays}
                  onChange={(e) => setForm((f) => ({ ...f, horizonDays: Number(e.target.value) }))}
                />
                <span className="text-[15px] text-fg-2">days ahead</span>
              </div>
              {errors.horizonDays && <p id="err-horizonDays" data-testid="err-horizonDays" className={errCls}>{errors.horizonDays}</p>}
              {horizonCapped && (
                <p id="horizon-capped-hint" data-testid="horizon-capped-hint" className="text-[13px] leading-relaxed text-fg-2">
                  Planning uses the first {MAX_HORIZON_DAYS} days. Lower this to save a new horizon.
                </p>
              )}
            </FieldBox>
          </div>
          <div className="flex min-w-0">
            <FieldBox label="Min chunk">
              <DurationStepper
                maxMs={MAX_CHUNK_MS}
                valueMs={form.defaultMinChunkMs}
                onChange={(ms) => setForm((f) => ({ ...f, defaultMinChunkMs: ms }))}
                label="min"
              />
              {chunkKept('defaultMinChunkMs') && <p data-testid="hint-defaultMinChunkMs" className="text-[13px] leading-relaxed text-fg-2">Outside 5 min–7 days. Change it to save a new default.</p>}
              {errors.defaultMinChunkMs && <p data-testid="err-defaultMinChunkMs" className={errCls}>{errors.defaultMinChunkMs}</p>}
            </FieldBox>
          </div>
          <div className="flex min-w-0">
            <FieldBox label="Max chunk">
              <DurationStepper
                maxMs={MAX_CHUNK_MS}
                valueMs={form.defaultMaxChunkMs}
                onChange={(ms) => setForm((f) => ({ ...f, defaultMaxChunkMs: ms }))}
                label="max"
              />
              {chunkKept('defaultMaxChunkMs') && <p data-testid="hint-defaultMaxChunkMs" className="text-[13px] leading-relaxed text-fg-2">Longer than 7 days. Change it to save a new default.</p>}
              {errors.defaultMaxChunkMs && <p data-testid="err-defaultMaxChunkMs" className={errCls}>{errors.defaultMaxChunkMs}</p>}
            </FieldBox>
          </div>
        </div>

        <label className="flex cursor-pointer items-center gap-2.5 text-[15px]">
          <input
            type="checkbox"
            data-testid="require-start"
            checked={form.requireStartToTrack}
            onChange={(e) => setForm((f) => ({ ...f, requireStartToTrack: e.target.checked }))}
            className={CHECKBOX}
          />
          Only count time after I press Start
        </label>

        <div className="flex flex-col gap-1.5">
          <label className="flex cursor-pointer items-center gap-2.5 text-[15px]">
            <input
              type="checkbox"
              data-testid="fill-short-gaps"
              aria-describedby="fill-short-gaps-help"
              checked={form.fillShortGaps ?? false}
              onChange={(e) => setForm((f) => ({ ...f, fillShortGaps: e.target.checked }))}
              className={CHECKBOX}
            />
            Fill short gaps
          </label>
          <p id="fill-short-gaps-help" data-testid="fill-short-gaps-help" className="pl-[30px] text-[13px] leading-relaxed text-fg-2">
            Short free gaps get used too: when the next part of a task does not fit a gap, a shorter part goes
            there instead, never shorter than the task&apos;s min chunk. A task may be cut into more, shorter parts,
            and some can have odd lengths (like 37½ min). With &ldquo;Only count time after I press Start&rdquo; on,
            the gap starting right now only takes full-size parts.
          </p>
        </div>
      </section>

      {error && <p data-testid="form-error" className={errCls}>{error.message}</p>}

      <div className="flex items-center gap-3.5">
        <PrimaryButton large data-testid="save" disabled={!ok || saving} onClick={(e) => { saveButtonRef.current = e.currentTarget; save(); }}>
          Save
        </PrimaryButton>
        <span role="status" className="text-[13px] text-fg-2">
          {dirty
            ? <span data-testid="unsaved">Unsaved changes</span>
            : justSaved && <span data-testid="saved">Saved</span>}
        </span>
      </div>

      {confirmOn && (
        <ConfirmDialog
          title="Only count time after you press Start?"
          message={REQUIRE_START_CONFIRM_TEXT}
          onConfirm={confirmRequireStart}
          onCancel={cancelRequireStart}
          restoreTo={saveButtonRef}
        />
      )}
    </div>
  );
}
