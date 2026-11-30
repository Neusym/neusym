import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Screen, detectColorDepth, renderDiff, rgbTo256 } from '../src/screen.js';
import { barHistory, bigText, bigWidth, buttons, inputLine, listRow, meter, panel, toggle } from '../src/widgets.js';
import { displayWidth, formatDuration, padEnd, sanitize, truncate, wrap } from '../src/text.js';

describe('text helpers', () => {
  it('sanitizes control and escape characters', () => {
    assert.equal(sanitize('a\x1b[31mred\x07\nb'), 'a [31mred  b');
  });

  it('measures wide and combining characters', () => {
    assert.equal(displayWidth('abc'), 3);
    assert.equal(displayWidth('日本'), 4);
    assert.equal(displayWidth('é'), 1);
  });

  it('truncates, pads and wraps by columns', () => {
    assert.equal(truncate('hello world', 8), 'hello w…');
    assert.equal(truncate('hi', 8), 'hi');
    assert.equal(truncate('日本語です', 5), '日本…');
    assert.equal(padEnd('ab', 5), 'ab   ');
    assert.deepEqual(wrap('one two three four', 9), ['one two', 'three', 'four']);
    assert.deepEqual(wrap('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
    const clipped = wrap('a b c d e f g h', 3, 2);
    assert.equal(clipped.length, 2);
    assert.ok(clipped[1]!.endsWith('…'));
  });

  it('formats durations in at most two units', () => {
    assert.equal(formatDuration(41_000), '41s');
    assert.equal(formatDuration(130_000), '2m 10s');
    assert.equal(formatDuration(3_900_000), '1h 05m');
    assert.equal(formatDuration(90_000_000), '1d 1h');
    assert.equal(formatDuration(-1), '-');
  });
});

describe('Screen and renderDiff', () => {
  it('clips text to the screen and to a clip rectangle', () => {
    const s = new Screen(6, 2);
    assert.equal(s.put(4, 0, 'abcdef'), 2);
    assert.equal(s.lines()[0], '    ab');
    s.put(0, 1, 'abcdef', {}, { x: 1, y: 1, w: 3, h: 1 });
    assert.equal(s.lines()[1], ' bcd  ');
  });

  it('never lets a control sequence in drawn text reach the output', () => {
    const s = new Screen(20, 1);
    s.put(0, 0, 'evil\x1b[2Jtext\x1b]0;title\x07');
    const out = renderDiff(undefined, s, 24);
    const stripped = out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    assert.ok(!stripped.includes('\x1b'), JSON.stringify(stripped));
    assert.ok(!out.includes('\x1b[2Jtext'));
  });

  it('keeps a wide character on two cells', () => {
    const s = new Screen(6, 1);
    s.put(0, 0, '日a');
    assert.equal(s.get(0, 0)?.ch, '日');
    assert.equal(s.get(1, 0)?.ch, '');
    assert.equal(s.get(2, 0)?.ch, 'a');
    assert.equal(s.put(5, 0, '日'), 0, 'a wide character does not start in the last column');
  });

  it('writes only the changed span after the first frame', () => {
    const a = new Screen(20, 3);
    a.put(0, 0, 'hello');
    a.put(0, 2, 'static');
    const first = renderDiff(undefined, a, 24);
    assert.ok(first.includes('\x1b[2J'));
    assert.ok(first.includes('hello') && first.includes('static'));

    const b = new Screen(20, 3);
    b.put(0, 0, 'hellp');
    b.put(0, 2, 'static');
    const second = renderDiff(a, b, 24);
    assert.ok(!second.includes('\x1b[2J'));
    assert.ok(second.includes('\x1b[1;5H'), 'moves to the one changed cell');
    assert.ok(second.includes('p'));
    assert.ok(!second.includes('static'));
    assert.equal(renderDiff(b, b, 24).replace(/\x1b\[\?2026[hl]|\x1b\[0m/g, ''), '');
  });

  it('redraws everything when the size changes', () => {
    const a = new Screen(10, 2);
    const b = new Screen(12, 2);
    assert.ok(renderDiff(a, b, 24).includes('\x1b[2J'));
  });

  it('emits truecolor, 256-color or no color by depth', () => {
    const s = new Screen(4, 1);
    s.put(0, 0, 'x', { fg: 0xff0000, bold: true });
    assert.ok(renderDiff(undefined, s, 24).includes('38;2;255;0;0'));
    assert.ok(renderDiff(undefined, s, 8).includes('38;5;196'));
    const none = renderDiff(undefined, s, 0);
    assert.ok(!none.includes('38;'));
    assert.ok(none.includes('1m') || none.includes(';1'));
  });

  it('maps grays and colors into the 256 palette', () => {
    assert.equal(rgbTo256(0x000000), 16);
    assert.equal(rgbTo256(0xffffff), 231);
    assert.ok(rgbTo256(0x808080) >= 232 && rgbTo256(0x808080) <= 255);
    assert.equal(rgbTo256(0x00ff00), 46);
  });

  it('picks a color depth from the environment', () => {
    assert.equal(detectColorDepth({ NO_COLOR: '1', COLORTERM: 'truecolor' }), 0);
    assert.equal(detectColorDepth({ COLORTERM: 'truecolor' }), 24);
    assert.equal(detectColorDepth({ TERM: 'xterm-256color' }), 8);
    assert.equal(detectColorDepth({ TERM: 'dumb' }), 0);
  });
});

describe('widgets', () => {
  it('draws a panel with its header and returns the content area', () => {
    const s = new Screen(40, 10);
    const inner = panel(s, { x: 0, y: 0, w: 40, h: 10 }, { title: 'Agents', sub: '3 running', right: '3', icon: '◆' });
    const lines = s.lines();
    assert.ok(lines[1]!.includes('◆ Agents'));
    assert.ok(lines[1]!.trimEnd().endsWith('3 │'));
    assert.ok(lines[2]!.includes('3 RUNNING'));
    assert.ok(inner.w > 0 && inner.y >= 4 && inner.y + inner.h <= 9);
    assert.equal(lines[0]![0], '┌');
    const f = new Screen(10, 4);
    panel(f, { x: 0, y: 0, w: 10, h: 4 }, { title: 'x', focused: true });
    assert.equal(f.lines()[0]![0], '┏');
  });

  it('fills a meter in proportion and draws the marker', () => {
    const s = new Screen(10, 1);
    meter(s, 0, 0, 10, 0.5, { marker: 0.8 });
    const line = s.lines()[0]!;
    assert.equal(line[8], '┃');
    assert.equal(s.get(0, 0)?.style.fg, 0xe8b79a);
    assert.equal(s.get(7, 0)?.style.fg, 0x23283f);
    const empty = new Screen(4, 1);
    meter(empty, 0, 0, 4, Number.NaN);
    assert.equal(empty.get(0, 0)?.style.fg, 0x23283f);
  });

  it('scales history bars to the tallest and mutes chosen ones', () => {
    const s = new Screen(8, 4);
    barHistory(s, 0, 0, 8, 3, [0, 1, 2, 4], { muted: [false, true, false, false], marks: [false, false, false, true] });
    const rows = s.lines();
    assert.equal(rows[0]![6], '█', 'tallest bar reaches the top row (slot 2, bar 4 at column 6)');
    assert.equal(rows[0]![2], ' ', 'smaller bars do not');
    assert.equal(s.get(2, 2)?.style.fg, 0x4a4048, 'muted bar is dim');
    assert.equal(s.get(6, 3)?.style.fg, 0xe8b79a, 'marked baseline segment is lit');
    assert.equal(rows[2]![0], ' ', 'a zero value draws nothing');
  });

  it('moves the toggle knob', () => {
    const off = new Screen(4, 1);
    toggle(off, 0, 0, false);
    const on = new Screen(4, 1);
    toggle(on, 0, 0, true);
    assert.equal(off.get(0, 0)?.style.bg, 0x8c7f78);
    assert.equal(off.get(3, 0)?.style.bg, 0x23283f);
    assert.equal(on.get(0, 0)?.style.bg, 0x23283f);
    assert.equal(on.get(3, 0)?.style.bg, 0xe8b79a);
  });

  it('lays out buttons and big digits', () => {
    const s = new Screen(44, 3);
    buttons(s, 0, 0, 44, [{ label: 'Power-saver' }, { label: 'Balanced' }, { label: 'Performance' }], 1, true);
    assert.ok(s.lines()[1]!.includes('Balanced'));
    const b = new Screen(12, 3);
    bigText(b, 0, 0, '21%');
    assert.equal(bigWidth('21%'), 11);
    assert.deepEqual(b.lines().map((l) => l.trimEnd()), ['╺━┓  ╻  o ╱', '┏━┛  ┃   ╱', '┗━╸  ╹  ╱ o']);
  });

  it('scrolls the input so the cursor stays visible and reports its column', () => {
    const s = new Screen(12, 1);
    assert.equal(inputLine(s, 0, 0, 12, '', 0, 'type here'), 2);
    assert.ok(s.lines()[0]!.includes('type here'));
    const t = new Screen(12, 1);
    const col = inputLine(t, 0, 0, 12, 'abcdefghijklmnopqrstuvwxyz', 26, '');
    assert.ok(col <= 11);
    assert.ok(t.lines()[0]!.trimEnd().endsWith('z'));
  });

  it('marks the selected list row', () => {
    const s = new Screen(30, 2);
    listRow(s, 0, 0, 30, true, [{ text: 'fix-login', width: 12 }, { text: '2m', width: 0, align: 'right' }]);
    listRow(s, 0, 1, 30, false, [{ text: 'add-tests', width: 12 }]);
    assert.equal(s.lines()[0]![0], '▌');
    assert.equal(s.lines()[1]![0], ' ');
    assert.ok(s.lines()[0]!.includes('fix-login'));
  });
});
