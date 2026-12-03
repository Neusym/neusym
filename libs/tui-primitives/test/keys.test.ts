import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { flushKeys, isChar, parseKeys } from '../src/keys.js';

const names = (input: string) => parseKeys(input).keys.map((k) => `${k.ctrl ? 'C-' : ''}${k.alt ? 'M-' : ''}${k.shift ? 'S-' : ''}${k.name}${k.text !== undefined ? `:${k.text}` : ''}`);

describe('parseKeys', () => {
  it('groups typed characters into one text key', () => {
    assert.deepEqual(names('hello'), ['text:hello']);
    assert.deepEqual(names('héllo 日本'), ['text:héllo 日本']);
  });

  it('decodes arrows, home/end, page and delete keys', () => {
    assert.deepEqual(names('\x1b[A\x1b[B\x1b[C\x1b[D'), ['up', 'down', 'right', 'left']);
    assert.deepEqual(names('\x1b[H\x1b[F\x1bOH\x1bOF'), ['home', 'end', 'home', 'end']);
    assert.deepEqual(names('\x1b[5~\x1b[6~\x1b[3~'), ['pageup', 'pagedown', 'delete']);
  });

  it('decodes modifiers on cursor keys and shift-tab', () => {
    assert.deepEqual(names('\x1b[1;5D'), ['C-left']);
    assert.deepEqual(names('\x1b[1;3C'), ['M-right']);
    assert.deepEqual(names('\x1b[Z'), ['S-tab']);
  });

  it('decodes control keys, enter, tab and backspace', () => {
    assert.deepEqual(names('\r\t\x7f'), ['enter', 'tab', 'backspace']);
    assert.deepEqual(names('\x03\x10\x01'), ['C-c', 'C-p', 'C-a']);
    assert.deepEqual(names('\n'), ['C-j']);
  });

  it('decodes alt+key', () => {
    assert.deepEqual(names('\x1bb'), ['M-text:b']);
    assert.deepEqual(names('\x1b\x7f'), ['M-backspace']);
  });

  it('decodes a bracketed paste as one key, keeping its newlines as \\n', () => {
    assert.deepEqual(names('\x1b[200~line one\r\nline two\x1b[201~x'), ['paste:line one\nline two', 'text:x']);
  });

  it('decodes mouse wheel reports and ignores other mouse reports', () => {
    assert.deepEqual(names('\x1b[<64;10;5M\x1b[<65;10;5M'), ['wheelup', 'wheeldown']);
    assert.deepEqual(names('\x1b[<0;10;5M\x1b[<0;10;5m'), []);
  });

  it('holds back an unfinished sequence until the rest arrives', () => {
    const first = parseKeys('a\x1b[1;');
    assert.deepEqual(first.keys.map((k) => k.text), ['a']);
    assert.equal(first.rest, '\x1b[1;');
    assert.deepEqual(parseKeys(`${first.rest}5C`).keys.map((k) => `${k.ctrl}${k.name}`), ['trueright']);
    const paste = parseKeys('\x1b[200~half');
    assert.equal(paste.keys.length, 0);
    assert.equal(paste.rest, '\x1b[200~half');
  });

  it('turns a lone ESC into the Escape key only when flushed', () => {
    const r = parseKeys('\x1b');
    assert.equal(r.keys.length, 0);
    assert.equal(r.rest, '\x1b');
    assert.deepEqual(flushKeys(r.rest).map((k) => k.name), ['escape']);
    assert.deepEqual(flushKeys(''), []);
    assert.deepEqual(names('\x1b\x1b'), ['escape']);
  });

  it('drops stray control bytes', () => {
    assert.deepEqual(names('a\x00b'.replace('\x00', '\x1c')), ['text:a', 'text:b']);
  });

  it('isChar matches an unmodified typed character only', () => {
    assert.ok(isChar({ name: 'text', text: 'q' }, 'q'));
    assert.ok(!isChar({ name: 'text', text: 'q', alt: true }, 'q'));
    assert.ok(!isChar({ name: 'text', text: 'qq' }, 'q'));
    assert.ok(!isChar({ name: 'enter' }, 'q'));
  });
});
