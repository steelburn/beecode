/**
 * The generative-UI compiler: a parsed `ui` tree in, escaped markup out.
 *
 * Three rules hold here and nowhere else:
 *
 * - the model supplied every value, so every value is escaped, never trusted;
 * - a bad widget is a message, not a blank — the result is a value, and the renderer shows
 *   the source next to the error;
 * - no `<script>` is ever emitted, so a compiled widget is safe in an inert slate and in
 *   the transcript alike.
 *
 * The stylesheet travels with the markup (`UI_CSS`, inlined in the `<figure>`) because a
 * promoted slate is served without the app stylesheet and the components must look the same
 * in both places. Every selector is prefixed `ui-`, so inlining it once per widget in a
 * transcript is harmless.
 */
import type { UiElement, UiValue } from './uiLang';
import { isElement, uiParse } from './uiLang';
import type { UiComponent, UiFormSpec, UiPropSpec, UiRenderContext } from './uiRegistry';
import { uiComponent, uiComponentNames } from './uiRegistry';
import type { SlateSubmitField, SlateSubmitSchema } from './slateSubmit';
import { isSlateFieldName } from './slateSubmit';

export const UI_CSS = [
  '.ui-block{margin:12px 0;padding:10px 12px;border:1px solid rgba(128,128,128,.3);border-radius:10px;background:rgba(128,128,128,.06);color:inherit;font:inherit;font-size:.94em;line-height:1.5}',
  '.ui-block *{box-sizing:border-box}',
  '.ui-stack{display:flex;flex-direction:column;gap:10px}',
  '.ui-callout{border-left:3px solid rgba(128,128,128,.6);border-radius:6px;padding:6px 10px;background:rgba(128,128,128,.08)}',
  '.ui-callout-info{border-left-color:#3b82f6}',
  '.ui-callout-warn{border-left-color:#f59e0b}',
  '.ui-callout-ok{border-left-color:#22c55e}',
  '.ui-callout-danger{border-left-color:#ef4444}',
  '.ui-callout-title{display:block;font-weight:600;margin-bottom:2px}',
  '.ui-callout p{margin:0}',
  '.ui-table{margin:0}',
  '.ui-table figcaption{font-weight:600;margin-bottom:4px}',
  '.ui-table-scroll{overflow-x:auto}',
  '.ui-table table{border-collapse:collapse;width:100%;font-size:.96em}',
  '.ui-table th,.ui-table td{border:1px solid rgba(128,128,128,.3);padding:4px 8px;text-align:left;vertical-align:top}',
  '.ui-table th{background:rgba(128,128,128,.12);font-weight:600}',
  '.ui-list-title,.ui-kv-title{font-weight:600;margin-bottom:4px}',
  '.ui-list ul,.ui-list ol{margin:0;padding-left:18px}',
  '.ui-kv{margin:0}',
  '.ui-kv dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 12px;margin:0}',
  '.ui-kv dt{margin:0;opacity:.75}',
  '.ui-kv dd{margin:0}',
  '.ui-tabs{display:flex;flex-direction:column;gap:6px}',
  '.ui-tab{border:1px solid rgba(128,128,128,.3);border-radius:8px;padding:6px 10px}',
  '.ui-tab summary{cursor:pointer;font-weight:600}',
  '.ui-tab-body{margin-top:8px}',
  '.ui-doc{margin:0;padding:16px;min-height:100vh;display:flex;flex-direction:column;justify-content:center;background:#0b0d11;color:#e6e8ec;font:14px/1.5 system-ui,-apple-system,Segoe UI,sans-serif}',
  '.ui-form{display:flex;flex-direction:column;gap:8px}',
  '.ui-form-label{font-weight:600}',
  '.ui-form-choices{display:flex;flex-direction:column;gap:6px}',
  '.ui-choice{display:flex;align-items:center;gap:8px;padding:6px 10px;border:1px solid rgba(128,128,128,.35);border-radius:8px;cursor:pointer}',
  '.ui-choice:hover{background:rgba(128,128,128,.14)}',
  '.ui-form-input{padding:6px 10px;border:1px solid rgba(128,128,128,.35);border-radius:8px;background:transparent;color:inherit;font:inherit}',
  '.ui-form-actions{display:flex;align-items:center;gap:10px}',
  '.ui-form-send{padding:6px 14px;border:1px solid rgba(128,128,128,.5);border-radius:8px;background:rgba(128,128,128,.16);color:inherit;font:inherit;cursor:pointer}',
  '.ui-form-send[disabled]{opacity:.6;cursor:default}',
  '.ui-form-status{font-size:.9em;opacity:.85}',
  '.ui-form-status-err{color:#ff8d8d;opacity:1}',
  '.ui-form-status-ok{color:#7fd88f;opacity:1}',
  '.ui-doc .ui-block{margin:0}',
].join('');

export interface UiCompileOk {
  ok: true;
  /** Self-contained markup: the widget plus its `<style>` block. */
  html: string;
  /**
   * The form the widget collects, derived from the components' declarations. Absent means
   * the widget is display-only, and that absence is what the transcript and a static slate
   * both rely on.
   */
  submit?: SlateSubmitSchema;
}

export interface UiCompileFail {
  ok: false;
  /** One line, already carrying the DSL line number when it is known. */
  error: string;
}

export type UiCompileResult = UiCompileOk | UiCompileFail;

/** Internal only; `uiCompile` converts it to a result. */
class UiCompileError extends Error {
  located = false;
}

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isComposite(value: UiValue): boolean {
  return typeof value === 'object' && value !== null;
}

function typeName(value: UiValue): string {
  if (value === null) return 'nothing';
  if (Array.isArray(value)) return 'a list';
  if (isElement(value)) return `component ${value.name}`;
  if (typeof value === 'object') return 'an object';
  return typeof value;
}

function validateProp(component: UiComponent, spec: UiPropSpec, value: UiValue): void {
  const wrong = (): UiCompileError =>
    new UiCompileError(`${component.name}: prop "${spec.name}" must be ${spec.type}, got ${typeName(value)}`);
  switch (spec.type) {
    case 'string':
      if (typeof value !== 'string') throw wrong();
      if (spec.oneOf && !spec.oneOf.includes(value)) {
        throw new UiCompileError(
          `${component.name}: prop "${spec.name}" must be one of ${spec.oneOf.join(', ')}, got ${JSON.stringify(value)}`,
        );
      }
      return;
    case 'number':
      if (typeof value !== 'number') throw wrong();
      return;
    case 'boolean':
      if (typeof value !== 'boolean') throw wrong();
      return;
    case 'array':
      if (!Array.isArray(value)) throw wrong();
      return;
    case 'textList':
      if (!Array.isArray(value) || value.some(isComposite)) {
        throw new UiCompileError(`${component.name}: prop "${spec.name}" must be a list of plain values`);
      }
      return;
    case 'element':
      if (!isElement(value)) throw wrong();
      return;
    case 'elementList':
      if (!Array.isArray(value) || value.some((item) => !isElement(item))) {
        throw new UiCompileError(`${component.name}: prop "${spec.name}" must be a list of components`);
      }
      return;
  }
}

/** Positional arguments bind to the props in declaration order; named ones bind by name. */
function bindProps(component: UiComponent, element: UiElement): Record<string, UiValue> {
  const props: Record<string, UiValue> = {};
  let position = 0;
  for (const arg of element.args) {
    let spec: UiPropSpec | undefined;
    if (arg.key === undefined) {
      spec = component.props[position];
      position += 1;
      if (!spec) throw new UiCompileError(`${component.name}: too many positional arguments`);
    } else {
      spec = component.props.find((prop) => prop.name === arg.key);
      if (!spec) throw new UiCompileError(`${component.name} has no prop "${arg.key}"`);
    }
    if (spec.name in props) throw new UiCompileError(`${component.name}: prop "${spec.name}" given twice`);
    props[spec.name] = arg.value;
  }
  for (const spec of component.props) {
    if (spec.name in props) continue;
    if (spec.default !== undefined) props[spec.name] = spec.default;
    else if (spec.required) {
      throw new UiCompileError(`${component.name} is missing required prop "${spec.name}"`);
    }
  }
  for (const spec of component.props) {
    if (spec.name in props) validateProp(component, spec, props[spec.name] as UiValue);
  }
  return props;
}

/**
 * The field one component contributes, from the props the compiler has already validated.
 * The name rule is the submit channel's own, so a widget can never post a field the sink
 * would refuse.
 */
function formField(
  component: UiComponent,
  form: UiFormSpec,
  props: Record<string, UiValue>,
): SlateSubmitField {
  const name = props[form.nameProp];
  if (typeof name !== 'string' || !isSlateFieldName(name)) {
    throw new UiCompileError(
      `${component.name}: "name" must be a field name — lower-case letters, digits and _, starting with a letter`,
    );
  }
  const field: SlateSubmitField = { name, type: form.type };
  const label = form.labelProp ? props[form.labelProp] : undefined;
  if (typeof label === 'string' && label.trim()) field.label = label.trim();
  const options = form.optionsProp ? props[form.optionsProp] : undefined;
  if (Array.isArray(options)) {
    field.options = options.map((option) => (option === null ? '' : String(option)));
  }
  if (form.required) field.required = true;
  return field;
}

/** The schema a slate gets, or nothing when no component asked the reader for input. */
function formSchema(fields: SlateSubmitField[]): SlateSubmitSchema | undefined {
  if (!fields.length) return undefined;
  const seen = new Set<string>();
  for (const field of fields) {
    if (seen.has(field.name)) {
      throw new UiCompileError(`two widgets post the same field "${field.name}"`);
    }
    seen.add(field.name);
  }
  return { fields };
}

function renderElementInner(element: UiElement, fields: SlateSubmitField[]): string {
  const component = uiComponent(element.name);
  if (!component) {
    throw new UiCompileError(
      `unknown component "${element.name}" (known: ${uiComponentNames().join(', ')})`,
    );
  }
  const props = bindProps(component, element);
  if (component.form) fields.push(formField(component, component.form, props));

  const text = (value: UiValue): string => {
    if (isComposite(value)) {
      throw new UiCompileError(`${component.name}: expected text, got ${typeName(value)}`);
    }
    return esc(value === null ? '' : String(value));
  };
  const renderOne = (value: UiValue): string => {
    if (!isElement(value)) {
      throw new UiCompileError(`${component.name}: expected a component, got ${typeName(value)}`);
    }
    return renderElement(value, fields);
  };
  const ctx: UiRenderContext = {
    esc,
    text,
    element: renderOne,
    children: (value) => {
      if (!Array.isArray(value)) {
        throw new UiCompileError(`${component.name}: expected a list of components`);
      }
      return value.map(renderOne).join('');
    },
    fail: (message) => {
      throw new UiCompileError(`${component.name}: ${message}`);
    },
  };
  return component.render(props, ctx);
}

function renderElement(element: UiElement, fields: SlateSubmitField[]): string {
  try {
    return renderElementInner(element, fields);
  } catch (err) {
    if (err instanceof UiCompileError && !err.located) {
      const located = new UiCompileError(`line ${element.line}: ${err.message}`);
      located.located = true;
      throw located;
    }
    throw err;
  }
}

/**
 * Compile a `ui` fence body. Never throws: an unknown component, a missing prop or a
 * hostile value comes back as `{ ok: false, error }` so the transcript can show the source
 * with the reason beside it.
 */
export function uiCompile(source: string): UiCompileResult {
  const parsed = uiParse(source);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  try {
    const fields: SlateSubmitField[] = [];
    const body = renderElement(parsed.root, fields);
    const submit = formSchema(fields);
    return {
      ok: true,
      html: `<figure class="ui-block" data-ui="1"><style>${UI_CSS}</style>${body}</figure>`,
      ...(submit ? { submit } : {}),
    };
  } catch (err) {
    if (err instanceof UiCompileError) return { ok: false, error: err.message };
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
/**
 * The submit runtime a live slate carries when its widget collects input.
 *
 * It is the whole of a widget's behaviour: collect the fields, post `{ submissionId,
 * fields }` to the slate's own submit path and say what happened. It knows nothing about
 * the fields it sends — which is what lets the compiler keep handing markup to a host that
 * runs it under `script-src 'unsafe-inline'` and nothing wider.
 */
export const UI_SUBMIT_SCRIPT = [
  '(function(){',
  "var forms=document.querySelectorAll('form[data-ui-form]');",
  'for(var i=0;i<forms.length;i++){(function(form){',
  "var status=form.querySelector('.ui-form-status');",
  "var button=form.querySelector('.ui-form-send');",
  'function say(text,kind){if(!status)return;status.textContent=text;' +
    "status.className='ui-form-status'+(kind?' ui-form-status-'+kind:'');}",
  "form.addEventListener('submit',function(event){",
  'event.preventDefault();',
  'var fields={};',
  'new FormData(form).forEach(function(value,key){fields[key]=String(value);});',
  'var id=(self.crypto&&self.crypto.randomUUID)?self.crypto.randomUUID():' +
    "String(Date.now())+'-'+Math.random().toString(16).slice(2);",
  'if(button)button.disabled=true;',
  "say('Sending...','');",
  "fetch(location.pathname+'/submit',{method:'POST'," +
    "headers:{'content-type':'application/json'}," +
    'body:JSON.stringify({submissionId:id,fields:fields})})',
  '.then(function(response){return response.json();})',
  '.then(function(body){',
  'if(body&&body.ok){say(\'Sent.\',\'ok\');' +
    "var done=form.querySelectorAll('input,button,select,textarea');" +
    'for(var k=0;k<done.length;k++)done[k].disabled=true;return;}',
  'var errors=(body&&body.errors)||[];',
  "say(errors.length?errors.map(function(e){return (e&&e.field?e.field+': ':'')+" +
    "((e&&e.message)||'refused');}).join('; '):'the app refused the answer','err');",
  'if(button)button.disabled=false;',
  '})',
  '.catch(function(error){',
  "say('could not send: '+(error&&error.message?error.message:error),'err');",
  'if(button)button.disabled=false;',
  '});',
  '});',
  '})(forms[i]);}',
  '})();',
].join('');

/**
 * A whole page for a promoted slate: the compiled widget, its stylesheet and a body that
 * matches the other auto-promoted documents.
 *
 * A widget that collects input carries the submit runtime and returns `submit`, which says
 * the page has to be served live — the transcript can post nothing back. A display-only
 * widget carries no script at all, so it keeps the `script-src 'none'` of a static slate.
 */
export function uiDocument(
  source: string,
  options: { title?: string } = {},
):
  | { ok: true; content: string; submit?: SlateSubmitSchema }
  | { ok: false; error: string } {
  const compiled = uiCompile(source);
  if (!compiled.ok) return compiled;
  return {
    ok: true,
    content: [
      '<!doctype html>',
      '<html lang="en">',
      '<head>',
      '<meta charset="utf-8">',
      `<title>${esc(options.title ?? 'Widget')}</title>`,
      '<meta name="color-scheme" content="dark light">',
      '</head>',
      '<body class="ui-doc">',
      compiled.html,
      ...(compiled.submit ? [`<script>${UI_SUBMIT_SCRIPT}</script>`] : []),
      '</body>',
      '</html>',
      '',
    ].join('\n'),
    ...(compiled.submit ? { submit: compiled.submit } : {}),
  };
}
