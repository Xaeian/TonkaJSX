// scripts/ui/Code.jsx

// Painting rebuilds the whole document and hands it to the parser.
// A short file can afford that on every keystroke;
// past this many characters it cannot, so its colours land once the typing has settled instead.
const _PAINT_ALL = 40000;
const _PAINT_ms = 120;

// A dialog lays out every line at once: half a megabyte holds the page up to a second,
// and as long again on every key. Past this many characters it holds a text's head.
const _OPEN_MAX = 200 * 1000;

/**
 * Source in its own colours, to read or to write.
 * A transparent field lies over a painted copy of the same text, so the caret, the selection
 * and the scrolling are the browser's own while the colours are ours.
 * `Syntax` decides what a name is written in; without `onChange` the field is still there,
 * and `readOnly` takes it away.
 * `.focus()` puts the caret at the top, so the view starts there too.
 *
 * Mutators: .value, .lang, .readOnly, .focus(), .input
 *
 * @param {object} props
 * @param {string} [props.value]
 * @param {string} [props.lang]  a language id, or a file name to take one from
 * @param {string|number} [props.height]  "sm" 12rem, "md" 20rem, "lg" a page, or any length
 * @param {boolean} [props.readOnly]
 * @param {boolean} [props.wrap]  long lines fold instead of running off the side
 * @param {boolean} [props.numbers]  a gutter counting the source lines, folds and all;
 *   the column holds three digits and the count starts over past them, so it never widens
 * @param {(text:string) => void} [props.onChange]
 */
const Code = ({ value = "", lang, height, readOnly, wrap, numbers, onChange,
  class: className, ...rest }) => {
  const paint = <pre class="code-paint" aria-hidden="true"></pre>;
  // The stylesheet folds the field and the paint alike, `wrap` or not.
  // A native `wrap` on the field would also meet the kit's `[wrap]` and fold the field alone.
  const field = <textarea class="code-field" spellcheck={false}></textarea>;
  const el = (
    <div {...rest} {..._height(height)}
      class={["code", wrap && "code-wrap", numbers && "code-num", className]}>
      {paint}
      {field}
    </div>
  );

  let _lang = lang;
  let _soon = null;
  // A number wider than the column would push the text of that one line out of line
  // with the field, so the count wraps instead of the column growing.
  const no = numbers ? (i) => `<span class="code-no">${(i + 1) % 1000}</span>` : () => "";
  function repaint() {
    clearTimeout(_soon);
    paint.innerHTML = Syntax.paintLines(field.value, _lang)
      .map((r, i) => `<div class="code-line">${no(i)}${r}</div>`).join("");
  }
  function repaintSoon() {
    if(field.value.length < _PAINT_ALL) { repaint(); return; }
    clearTimeout(_soon);
    _soon = setTimeout(repaint, _PAINT_ms);
  }

  field.value = value ?? "";
  field.addEventListener("input", () => { repaintSoon(); onChange?.(field.value); });
  field.addEventListener("scroll", () => {
    paint.scrollTop = field.scrollTop;
    paint.scrollLeft = field.scrollLeft;
  });

  // Tab indents a field open to writing rather than leaving it,
  // and the modal's focus trap never sees it
  field.addEventListener("keydown", (e) => {
    if(e.key !== "Tab" || field.readOnly) return;
    e.preventDefault();
    e.stopPropagation();
    field.setRangeText("  ", field.selectionStart, field.selectionEnd, "end");
    repaintSoon();
    onChange?.(field.value);
  });

  UI.prop(el, "value", () => field.value, (v) => { field.value = v ?? ""; repaint(); });
  UI.prop(el, "lang", () => _lang, (v) => { _lang = v; repaint(); });
  UI.prop(el, "readOnly", () => field.readOnly, (v) => { field.readOnly = !!v; });
  el.focus = () => { field.setSelectionRange(0, 0); field.focus(); };
  el.input = field;

  el.readOnly = !!readOnly;
  repaint();
  return el;
};

/**
 * The same box in a dialog, titled by the file it holds.
 * `onSave` is what makes it writable:
 * given one, the footer gains a Save, and closing with unsaved text asks first.
 * It may return a promise, and the button waits on it.
 * A text past 200k characters shows its head, how much of it said beside its language,
 * and never saves.
 *
 * @param {string} name
 * @param {string} text
 * @param {object} [opts]
 * @param {(text:string) => (void|Promise)} [opts.onSave]
 * @param {string} [opts.lang]  a painter's own id, when the name would pick the wrong one
 * @returns {Element} the dialog, already open
 */
Code.open = (name, text, { onSave, lang } = {}) => {
  let dirty = false;
  const cut = text.length > _OPEN_MAX;
  if(cut) onSave = undefined; // a head saved would put its first part in place of the file
  const shown = cut ? text.slice(0, _OPEN_MAX) : text;

  const box = (
    <Code height="lg" wrap numbers value={shown} lang={lang || name} readOnly={!onSave}
      onChange={() => { if(!dirty) hold(); }} />
  );

  const saveBtn = onSave
    ? <Button variant="primary" icon="check" disabled onClick={save}>Save</Button>
    : null;
  const closeBtn = <Button icon="close" onClick={() => modal.close()}>
    {onSave ? "Cancel" : "Close"}
  </Button>;
  // Once there is something to lose, leaving takes a second click and says what it costs
  const dropBtn = onSave
    ? <ConfirmBtn icon="close" label="Cancel" confirmLabel="Discard" hidden
        onConfirm={() => close()} />
    : null;

  // The first change swaps the plain way out for the one that asks
  function hold() {
    dirty = true;
    saveBtn.disabled = false;
    closeBtn.hidden = true;
    dropBtn.hidden = false;
  }

  async function save() {
    saveBtn.loading = true;
    try { await onSave(box.value); }
    catch(e) { Alert.err(e.detail || e.message); return; }
    finally { saveBtn.loading = false; }
    dirty = false;
    close();
  }

  const badge = (
    <Badge variant="tint" color="neutral" size="sm" mono>{lang || Syntax.lang(name)}</Badge>
  );
  // How much of a long text the box holds, in the bytes the file weighs
  const weight = (words) => Kind.sizeText(new TextEncoder().encode(words).length);
  const part = cut && (
    <Badge variant="tint" color="wrn" size="sm" mono>
      first {weight(shown)} of {weight(text)}
    </Badge>
  );
  const title = <span>{name} {badge} {part}</span>;
  const modal = (
    <Modal once title={title} size="xl" noClickAway footer={<>{closeBtn}{dropBtn}{saveBtn}</>}
      onChange={(opened) => { if(opened) requestAnimationFrame(() => box.focus()); }}>
      {box}
    </Modal>
  );

  // Escape and the close button go through this property, so wrapping it sends every way out
  // to the one that asks: the first press arms Cancel, the next one takes it.
  const close = modal.close;
  modal.close = () => dirty ? dropBtn.click() : close();

  modal.open();
  return modal;
};

/**
 * Bytes of any file in the same dialog, as `Dump.read` reads them:
 * words when they are text, a dump otherwise. Nothing saves.
 * @param {string} name
 * @param {Uint8Array} bytes
 * @returns {Element} the dialog, already open
 */
Code.openBytes = (name, bytes) => {
  const { text, lang } = Dump.read(name, bytes);
  return Code.open(name, text, { lang });
};
