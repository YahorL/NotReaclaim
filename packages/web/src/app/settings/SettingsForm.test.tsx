import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import type { SettingsInput } from '../../api/types';
import { ApiError } from '../../api/client';
import { SettingsForm } from './SettingsForm';
import type { SettingsFormState } from './settingsForm';

const initial = (over: Partial<SettingsFormState> = {}): SettingsFormState => ({
  timezone: 'UTC',
  days: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, enabled: weekday >= 1 && weekday <= 5, start: '09:00', end: '17:00' })),
  horizonDays: 14, defaultMinChunkMs: 1_800_000, defaultMaxChunkMs: 7_200_000,
  meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, ...over,
});

describe('SettingsForm', () => {
  it('uses the full-size chunk steppers (screenshot 12), not the compact drawer variant', () => {
    render(<SettingsForm initial={initial()} onSave={vi.fn()} timezones={['UTC']} />);
    const steppers = screen.getAllByTestId('duration-stepper');
    expect(steppers).toHaveLength(2);
    for (const s of steppers) expect(s).not.toHaveAttribute('data-compact');
  });

  it('saves the converted input with off days omitted', () => {
    const onSave = vi.fn();
    render(<SettingsForm initial={initial()} onSave={onSave} timezones={['UTC', 'America/New_York']} />);
    fireEvent.click(screen.getByTestId('save'));
    const input = onSave.mock.calls[0]![0] as SettingsInput;
    expect(input.timezone).toBe('UTC');
    // Unchanged from what the server holds: left out, like the buffers (a horizon stored before the cap).
    expect(input).not.toHaveProperty('horizonDays');
    expect(input.workingHours).toHaveLength(5);
    expect(input.workingHours[0]).toEqual({ weekday: 1, startMinute: 540, endMinute: 1020 });
  });

  it('toggling a day off omits it from the saved input', () => {
    const onSave = vi.fn();
    render(<SettingsForm initial={initial()} onSave={onSave} timezones={['UTC']} />);
    fireEvent.click(screen.getByTestId('day-1-toggle'));
    fireEvent.click(screen.getByTestId('save'));
    const input = onSave.mock.calls[0]![0] as SettingsInput;
    expect(input.workingHours).toHaveLength(4);
    expect(input.workingHours.some((w) => w.weekday === 1)).toBe(false);
  });

  it('blocks save and shows a per-day error when end <= start', () => {
    const onSave = vi.fn();
    render(<SettingsForm initial={initial()} onSave={onSave} timezones={['UTC']} />);
    fireEvent.change(screen.getByTestId('day-1-end'), { target: { value: '08:00' } });
    fireEvent.click(screen.getByTestId('save'));
    expect(onSave).not.toHaveBeenCalled();
    expect(screen.getByTestId('err-day-1')).toBeInTheDocument();
  });

  it('the horizon input is capped at 90 days (the server\'s cap); 91 shows why and blocks Save before any request', () => {
    const onSave = vi.fn();
    render(<SettingsForm initial={initial()} onSave={onSave} timezones={['UTC']} />);
    const horizon = screen.getByTestId('horizon');
    expect(horizon).toHaveAttribute('max', '90');
    expect(horizon).toHaveAttribute('min', '1');
    fireEvent.change(horizon, { target: { value: '91' } });
    expect(screen.getByTestId('err-horizonDays')).toHaveTextContent('Horizon can be at most 90 days');
    expect(horizon).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByTestId('save')).toBeDisabled();
    fireEvent.click(screen.getByTestId('save'));
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(horizon, { target: { value: '90' } });
    expect(screen.queryByTestId('err-horizonDays')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('save'));
    expect((onSave.mock.calls[0]![0] as SettingsInput).horizonDays).toBe(90);
  });

  it('first-time setup (no row yet) sends the horizon even when unchanged', () => {
    const onSave = vi.fn();
    render(<SettingsForm initial={initial()} onSave={onSave} timezones={['UTC']} firstTime />);
    fireEvent.click(screen.getByTestId('save'));
    expect((onSave.mock.calls[0]![0] as SettingsInput).horizonDays).toBe(14);
  });

  it('reflects a timezone change in the saved input', () => {
    const onSave = vi.fn();
    render(<SettingsForm initial={initial()} onSave={onSave} timezones={['UTC', 'America/New_York']} />);
    fireEvent.change(screen.getByTestId('timezone'), { target: { value: 'America/New_York' } });
    fireEvent.click(screen.getByTestId('save'));
    expect((onSave.mock.calls[0]![0] as SettingsInput).timezone).toBe('America/New_York');
  });

  it('"Fill short gaps": a checkbox in the Scheduling card, off by default, saved with the rest', () => {
    const onSave = vi.fn();
    render(<SettingsForm initial={initial()} onSave={onSave} timezones={['UTC']} />);
    const box = screen.getByTestId('fill-short-gaps');
    expect(box).not.toBeChecked();
    expect(box).toHaveAccessibleName('Fill short gaps');
    // Plain-language help: what the user will notice, including the Require Start interplay.
    const help = screen.getByTestId('fill-short-gaps-help');
    expect(help).toHaveTextContent(/Short free gaps get used/);
    expect(help).toHaveTextContent(/never shorter than the task's min chunk/);
    expect(help).toHaveTextContent(/more, shorter parts/);
    expect(help).toHaveTextContent(/odd lengths/);
    expect(help).toHaveTextContent(/the gap starting right now only takes full-size parts/);
    // Not promised: "finishes earlier" (some tasks finish later) or "shorter than max" (the cut
    // starts below the evenly split part, not below max).
    expect(help).not.toHaveTextContent(/earlier|max chunk/);
    expect(screen.getByRole('region', { name: 'Scheduling' })).toContainElement(box);
    fireEvent.click(box);
    expect(screen.getByTestId('unsaved')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('save'));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ fillShortGaps: true }), expect.any(Function));
  });

  it('"Fill short gaps" prefills from the stored setting and turning it off saves false', () => {
    const onSave = vi.fn();
    render(<SettingsForm initial={initial({ fillShortGaps: true })} onSave={onSave} timezones={['UTC']} />);
    expect(screen.getByTestId('fill-short-gaps')).toBeChecked();
    fireEvent.click(screen.getByTestId('fill-short-gaps'));
    fireEvent.click(screen.getByTestId('save'));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ fillShortGaps: false }), expect.any(Function));
  });

  it('toggles requireStartToTrack and includes it on save', () => {
    const onSave = vi.fn();
    render(<SettingsForm initial={{ ...initial(), requireStartToTrack: false }} onSave={onSave} timezones={['UTC']} />);
    fireEvent.click(screen.getByTestId('require-start'));
    fireEvent.click(screen.getByTestId('save'));
    // Switching it ON asks first (U5).
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ requireStartToTrack: true }), expect.any(Function));
  });

  describe('confirming before switching Require Start ON (U5)', () => {
    const TEXT = 'Time tracked automatically so far is kept on the calendar but will no longer count as time spent while Require Start is on.';

    it('asks in a modal alert dialog before saving, with the owner-approved text; Confirm saves', () => {
      const onSave = vi.fn();
      render(<SettingsForm initial={initial({ requireStartToTrack: false })} onSave={onSave} timezones={['UTC']} />);
      fireEvent.click(screen.getByTestId('require-start'));
      fireEvent.click(screen.getByTestId('save'));
      expect(onSave).not.toHaveBeenCalled();
      const dialog = screen.getByRole('alertdialog');
      expect(dialog).toHaveAttribute('aria-modal', 'true');
      expect(dialog).toHaveAccessibleDescription(TEXT);
      // Portalled out of the page's `.glass` cards (a backdrop-filter would trap the fixed backdrop).
      expect(screen.getByTestId('confirm-backdrop').parentElement).toBe(document.body);
      // Focus starts on the safe choice.
      expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
      fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
      expect(onSave).toHaveBeenCalledTimes(1);
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ requireStartToTrack: true }), expect.any(Function));
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });

    it('Cancel saves nothing and turns the toggle back off', () => {
      const onSave = vi.fn();
      render(<SettingsForm initial={initial({ requireStartToTrack: false })} onSave={onSave} timezones={['UTC']} />);
      fireEvent.click(screen.getByTestId('require-start'));
      fireEvent.click(screen.getByTestId('save'));
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(onSave).not.toHaveBeenCalled();
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(screen.getByTestId('require-start')).not.toBeChecked();
      // Nothing else was changed, so nothing is unsaved.
      expect(screen.queryByTestId('unsaved')).toBeNull();
    });

    it('focus goes back to Save when the dialog closes (a click does not focus a button in Safari or jsdom)', () => {
      const onSave = vi.fn();
      render(<SettingsForm initial={initial({ requireStartToTrack: false })} onSave={onSave} timezones={['UTC']} />);
      fireEvent.click(screen.getByTestId('require-start'));
      fireEvent.click(screen.getByTestId('save'));
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.getByTestId('save')).toHaveFocus();
      fireEvent.click(screen.getByTestId('require-start'));
      fireEvent.click(screen.getByTestId('save'));
      fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
      expect(screen.getByTestId('save')).toHaveFocus();
    });

    it('Escape cancels the same way', () => {
      const onSave = vi.fn();
      render(<SettingsForm initial={initial({ requireStartToTrack: false })} onSave={onSave} timezones={['UTC']} />);
      fireEvent.click(screen.getByTestId('require-start'));
      fireEvent.click(screen.getByTestId('save'));
      fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
      expect(onSave).not.toHaveBeenCalled();
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(screen.getByTestId('require-start')).not.toBeChecked();
    });

    it('Cancel keeps the other unsaved edits (still "Unsaved changes")', () => {
      render(<SettingsForm initial={initial({ requireStartToTrack: false })} onSave={vi.fn()} timezones={['UTC']} />);
      fireEvent.click(screen.getByTestId('day-1-toggle'));
      fireEvent.click(screen.getByTestId('require-start'));
      fireEvent.click(screen.getByTestId('save'));
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.getByTestId('unsaved')).toBeInTheDocument();
    });

    it('turning it OFF needs no confirmation', () => {
      const onSave = vi.fn();
      render(<SettingsForm initial={initial({ requireStartToTrack: true })} onSave={onSave} timezones={['UTC']} />);
      fireEvent.click(screen.getByTestId('require-start'));
      fireEvent.click(screen.getByTestId('save'));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ requireStartToTrack: false }), expect.any(Function));
    });

    it('a save that keeps it on (already on) does not ask', () => {
      const onSave = vi.fn();
      render(<SettingsForm initial={initial({ requireStartToTrack: true })} onSave={onSave} timezones={['UTC']} />);
      fireEvent.click(screen.getByTestId('day-1-toggle'));
      fireEvent.click(screen.getByTestId('save'));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(onSave).toHaveBeenCalledTimes(1);
    });

    it('first-time setup (no settings row yet): no dialog; once saved, the rule applies again (W7)', () => {
      const onSave = vi.fn((_input: SettingsInput, onSaved: () => void) => onSaved());
      render(<SettingsForm initial={initial({ requireStartToTrack: false })} firstTime onSave={onSave} timezones={['UTC']} />);
      fireEvent.click(screen.getByTestId('require-start'));
      fireEvent.click(screen.getByTestId('save'));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ requireStartToTrack: true }), expect.any(Function));
      // Saved: there is a row now. Off → save → on asks.
      fireEvent.click(screen.getByTestId('require-start'));
      fireEvent.click(screen.getByTestId('save'));
      fireEvent.click(screen.getByTestId('require-start'));
      fireEvent.click(screen.getByTestId('save'));
      expect(screen.getByRole('alertdialog')).toBeInTheDocument();
      expect(onSave).toHaveBeenCalledTimes(2);
    });

    it('a first-time save that failed is still first-time: no dialog on the retry', () => {
      const onSave = vi.fn();
      render(<SettingsForm initial={initial({ requireStartToTrack: false })} firstTime onSave={onSave} timezones={['UTC']} />);
      fireEvent.click(screen.getByTestId('require-start'));
      fireEvent.click(screen.getByTestId('save'));
      fireEvent.click(screen.getByTestId('save'));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(onSave).toHaveBeenCalledTimes(2);
    });

    it('compares with what the server holds: on → save → off → save → on asks again', () => {
      const onSave = vi.fn((_input: SettingsInput, onSaved: () => void) => onSaved());
      render(<SettingsForm initial={initial({ requireStartToTrack: false })} onSave={onSave} timezones={['UTC']} />);
      fireEvent.click(screen.getByTestId('require-start'));
      fireEvent.click(screen.getByTestId('save'));
      fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
      fireEvent.click(screen.getByTestId('require-start'));
      fireEvent.click(screen.getByTestId('save'));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(onSave).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByTestId('require-start'));
      fireEvent.click(screen.getByTestId('save'));
      expect(screen.getByRole('alertdialog')).toBeInTheDocument();
      expect(onSave).toHaveBeenCalledTimes(2);
    });
  });

  it('edits the planner day start and saves it as minutes past midnight', () => {
    const onSave = vi.fn();
    render(<SettingsForm initial={initial()} onSave={onSave} timezones={['UTC']} />);
    expect(screen.getByTestId('day-start')).toHaveValue('00:00');
    fireEvent.change(screen.getByTestId('day-start'), { target: { value: '03:00' } });
    fireEvent.click(screen.getByTestId('save'));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ dayStartMinute: 180 }), expect.any(Function));
  });

  it('shows ✓ Saved and surfaces an ApiError', () => {
    const { rerender } = render(<SettingsForm initial={initial()} onSave={vi.fn()} timezones={['UTC']} justSaved />);
    expect(screen.getByTestId('saved')).toBeInTheDocument();
    rerender(<SettingsForm initial={initial()} onSave={vi.fn()} timezones={['UTC']} error={new ApiError(409, 'conflict', 'Nope')} />);
    expect(screen.getByTestId('form-error')).toHaveTextContent('Nope');
  });

  it('an edit after a save shows "Unsaved changes", not a stale "Saved"; saving clears it', () => {
    let saved: () => void = () => {};
    const onSave = vi.fn((_input: SettingsInput, onSaved: () => void) => { saved = onSaved; });
    const { rerender } = render(<SettingsForm initial={initial()} onSave={onSave} timezones={['UTC']} />);
    expect(screen.queryByTestId('unsaved')).toBeNull();
    fireEvent.change(screen.getByTestId('horizon'), { target: { value: '21' } });
    expect(screen.getByTestId('unsaved')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('save'));
    act(() => { saved(); });
    rerender(<SettingsForm initial={initial()} onSave={onSave} timezones={['UTC']} justSaved />);
    expect(screen.queryByTestId('unsaved')).toBeNull();
    expect(screen.getByTestId('saved')).toBeInTheDocument();
    // The mutation still reports success, but the form has moved on.
    fireEvent.change(screen.getByTestId('horizon'), { target: { value: '28' } });
    expect(screen.queryByTestId('saved')).toBeNull();
    expect(screen.getByTestId('unsaved')).toBeInTheDocument();
    // Editing back to what was saved is not a change.
    fireEvent.change(screen.getByTestId('horizon'), { target: { value: '21' } });
    expect(screen.queryByTestId('unsaved')).toBeNull();
  });

  it('clearing the day start shows an error and blocks Save instead of saving 00:00', () => {
    const onSave = vi.fn();
    render(<SettingsForm initial={initial({ dayStartMinute: 180 })} onSave={onSave} timezones={['UTC']} />);
    fireEvent.change(screen.getByTestId('day-start'), { target: { value: '' } });
    expect(screen.getByTestId('day-start')).toHaveValue('');
    expect(screen.getByTestId('err-dayStartMinute')).toBeInTheDocument();
    expect(screen.getByTestId('save')).toBeDisabled();
  });

  it('grows the weekday checkboxes on a coarse pointer', () => {
    render(<SettingsForm initial={initial()} onSave={vi.fn()} timezones={['UTC']} />);
    // The custom checkbox is 20px (h-5) everywhere now; a coarse pointer grows it to 24px.
    const toggle = screen.getByTestId('day-1-toggle');
    expect(toggle.className).toContain('coarse:h-6');
    expect(toggle.className).toContain('coarse:w-6');
    // Its label (box + day name) is the tap target, at least 44px tall on touch.
    expect(toggle.closest('label')!.className).toContain('coarse:min-h-11');
  });

  it('shows the weekly working-hours total and follows edits', () => {
    render(<SettingsForm initial={initial()} onSave={vi.fn()} timezones={['UTC']} />);
    expect(screen.getByTestId('weekly-total')).toHaveTextContent('40h per week'); // Mon–Fri 09:00–17:00
    fireEvent.click(screen.getByTestId('day-5-toggle'));
    expect(screen.getByTestId('weekly-total')).toHaveTextContent('32h per week');
    fireEvent.change(screen.getByTestId('day-1-end'), { target: { value: '17:30' } });
    expect(screen.getByTestId('weekly-total')).toHaveTextContent('32.5h per week');
  });

  it('groups the form into labelled cards with named controls', () => {
    render(<SettingsForm initial={initial()} onSave={vi.fn()} timezones={['UTC']} />);
    for (const name of ['Working hours', 'Timezone', 'Planner', 'Scheduling']) {
      expect(screen.getByRole('region', { name })).toBeInTheDocument();
    }
    expect(screen.getByRole('combobox', { name: 'Timezone' })).toBe(screen.getByTestId('timezone'));
    expect(screen.getByLabelText('Day starts at')).toBe(screen.getByTestId('day-start'));
    expect(screen.getByRole('spinbutton', { name: 'Planning horizon (days)' })).toBe(screen.getByTestId('horizon'));
    expect(screen.getByRole('checkbox', { name: 'Only count time after I press Start' })).toBe(screen.getByTestId('require-start'));
  });
});
