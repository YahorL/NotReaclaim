import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import { useElementWidth } from './useElementWidth';

/** Observers by element: `report` delivers a width to whoever still observes it. */
const observers = new Map<Element, (width: number) => void>();

class FakeResizeObserver {
  private el: Element | null = null;
  constructor(private cb: (entries: { contentRect: { width: number } }[]) => void) {}
  observe(el: Element) { this.el = el; observers.set(el, (width) => this.cb([{ contentRect: { width } }])); }
  disconnect() { if (this.el) observers.delete(this.el); }
}

function Pane({ shown }: { shown: boolean }) {
  const [ref, width] = useElementWidth<HTMLDivElement>();
  return <>{shown && <div ref={ref} data-testid="pane" />}<output>{width}</output></>;
}

const report = (el: Element, width: number) => act(() => { observers.get(el)?.(width); });

describe('useElementWidth', () => {
  beforeEach(() => { observers.clear(); vi.stubGlobal('ResizeObserver', FakeResizeObserver); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('follows the element when it leaves and a new one takes its place', () => {
    const { rerender } = render(<Pane shown />);
    const first = screen.getByTestId('pane');
    report(first, 900);
    expect(screen.getByRole('status')).toHaveTextContent('900');

    rerender(<Pane shown={false} />);
    report(first, 0); // a removed element reports 0: nobody listens any more
    expect(screen.getByRole('status')).toHaveTextContent('900');

    rerender(<Pane shown />);
    report(screen.getByTestId('pane'), 700);
    expect(screen.getByRole('status')).toHaveTextContent('700');
  });
});
