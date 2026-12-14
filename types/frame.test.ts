import { describe, expect, it } from 'vitest';
import { BUILT_IN_FRAMES, FRAME_H, FRAME_W, drawDateStamp } from './frame';

/**
 * The caption layout is measured off the artwork and differs per frame, so a
 * wrong constant produces a photo that looks fine in code review and wrong on
 * the print. Both built-ins use a centred two-line block in the quiet middle
 * of the footer.
 */

interface Drawn { text: string; x: number; y: number; align: string; font: string }

/** Pixel size out of a CSS font string, which may lead with a weight. */
const fontPx = (font: string) => Number(/(\d+(?:\.\d+)?)px/.exec(font)?.[1] ?? 0);

/** An outline pass, kept apart from the fills so the fill assertions still line up. */
interface Stroked { text: string; colour: string; lineWidth: number; font: string }

/** Records what was drawn. Text metrics are stubbed proportional to length. */
function recorder() {
  const drawn: Drawn[] = [];
  const stroked: Stroked[] = [];
  const ctx = {
    font: '', fillStyle: '', strokeStyle: '', lineJoin: 'miter', lineWidth: 1,
    textAlign: 'left', textBaseline: 'alphabetic',
    save() {}, restore() {},
    measureText: (t: string) => ({ width: t.length * 0.5 * fontPx(ctx.font) }),
    fillText(text: string, x: number, y: number) {
      drawn.push({ text, x, y, align: ctx.textAlign, font: ctx.font });
    },
    strokeText(text: string) {
      stroked.push({ text, colour: ctx.strokeStyle, lineWidth: ctx.lineWidth, font: ctx.font });
    },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, drawn, stroked };
}

const frame = (id: string) => {
  const f = BUILT_IN_FRAMES.find((b) => b.id === id);
  if (!f) throw new Error(`no built-in frame "${id}"`);
  return f;
};

const EVENT = { eventName: 'AI Learning Journey' };

/** Today, formatted the way the stamp writes it. */
const TODAY = (() => {
  const d = new Date();
  const m = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return `${d.getDate()} ${m[d.getMonth()]} ${d.getFullYear()}`;
})();

function draw(id: string) {
  const { ctx, drawn } = recorder();
  drawDateStamp(ctx, frame(id), FRAME_W, FRAME_H, EVENT);
  return drawn;
}

describe('drawDateStamp', () => {
  it('centres the event name above the date on the doodle frame', () => {
    for (const id of ['doodle']) {
      const slot = frame(id).captionSlot!;
      const [name, date] = draw(id);
      expect(name.text).toBe('AI Learning Journey');
      expect(name.align).toBe('center');
      expect(name.x).toBeCloseTo(FRAME_W / 2, 0);
      expect(name.y).toBeLessThan(date.y);
      expect(date.text).toBe(TODAY);
      expect(date.align).toBe('center');
      expect(date.x).toBeCloseTo(FRAME_W / 2, 0);
      expect(date.y).toBeCloseTo(slot.baselineFrac * FRAME_H, 0);
    }
  });

  it('shrinks a long name rather than overrunning its budget', () => {
    const { ctx, drawn } = recorder();
    const long = 'An Extraordinarily Long Event Name That Will Never Fit';
    drawDateStamp(ctx, frame('doodle'), FRAME_W, FRAME_H, { ...EVENT, eventName: long });

    const slot = frame('doodle').captionSlot!;
    const nominal = slot.nameAbove!.sizeFrac * FRAME_H;
    const size = fontPx(drawn[0].font);
    expect(size).toBeLessThan(nominal);
    expect(long.length * 0.5 * size).toBeLessThanOrEqual(
      slot.nameAbove!.maxWidthFrac * FRAME_W + 1,
    );
  });

  it('draws only the date when the event name is blank', () => {
    const { ctx, drawn } = recorder();
    drawDateStamp(ctx, frame('doodle'), FRAME_W, FRAME_H, { ...EVENT, eventName: '  ' });
    expect(drawn.map((d) => d.text)).toEqual([TODAY]);
  });

  it('sets the event name bold and the date regular', () => {
    const [name, date] = draw('doodle');
    expect(name.font).toMatch(/^bold /);
    expect(date.font).not.toMatch(/bold/);
  });

  // The name used to be outlined in its own colour, to thicken a bold that
  // Ink Free could only synthesise. It is set in Roboto now — which has a real
  // bold, as does every fallback behind it — so the outline would over-ink a
  // face already at the weight it was asked for. Nothing is stroked any more.
  it('strokes nothing: the name carries its own weight', () => {
    for (const id of ['doodle']) {
      const { ctx, stroked } = recorder();
      drawDateStamp(ctx, frame(id), FRAME_W, FRAME_H, EVENT);
      expect(stroked).toEqual([]);
    }
  });

  it('sets both caption lines in the same face, the name bold', () => {
    const [name, date] = draw('doodle');
    expect(name.font).toContain('Roboto');
    expect(date.font).toContain('Roboto');
    // Weight is what separates them now, not family.
    expect(name.font).toMatch(/^bold /);
    expect(date.font).not.toMatch(/bold/);
  });

  it('writes today, spelled out, with no way to pin a stale date', () => {
    const { ctx, drawn } = recorder();
    drawDateStamp(ctx, frame('doodle'), FRAME_W, FRAME_H, { eventName: '' });
    expect(drawn[0].text).toBe(TODAY);
    expect(drawn[0].text).toMatch(/^\d{1,2} [A-Z][a-z]{2} \d{4}$/);
  });

  it('writes only "Date: <today>" into the SPOH27 plaque, ignoring the event name', () => {
    const drawn = draw('spoh27');
    expect(drawn.map((d) => d.text)).toEqual([`Date: ${TODAY}`]);
    const stamp = frame('spoh27').dateStamp!;
    expect(drawn[0].align).toBe('center');
    expect(drawn[0].x).toBeCloseTo(stamp.xFrac * FRAME_W, 0);
    expect(drawn[0].y).toBeCloseTo(stamp.yFrac * FRAME_H, 0);
    expect(drawn[0].font).toMatch(/^600 \d+px 'Poppins'/);
  });

  it('prints nothing when the caption is turned off', () => {
    for (const id of ['spoh27', 'doodle']) {
      const { ctx, drawn } = recorder();
      drawDateStamp(ctx, frame(id), FRAME_W, FRAME_H, { ...EVENT, printCaption: false });
      expect(drawn).toEqual([]);
    }
  });
});
