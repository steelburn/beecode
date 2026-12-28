/**
 * The generative-UI component registry: the one declaration every other part reads.
 *
 * A component is declared once — name, props, render function — and both the prompt the
 * model sees (`uiPrompt`) and the markup the user sees (`uiCompile`) are derived from it, so
 * the two cannot drift. Render functions are pure string functions: no DOM, no React, no
 * event handling, which is what lets the same compile run in the service, in the renderer
 * and inside a served slate.
 *
 * Everything a component receives has already been validated and defaulted by
 * `uiCompile.ts`; every value it emits goes through `ctx.esc`, because the author of a
 * widget is the model.
 */
import type { UiObject, UiValue } from './uiLang';
import { isElement } from './uiLang';
import type { SlateSubmitFieldType } from './slateSubmit';

export type UiPropType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'element'
  | 'elementList'
  | 'textList'
  | 'array';

export interface UiPropSpec {
  name: string;
  type: UiPropType;
  required?: boolean;
  /** Used when the prop is absent. A prop with a default is never "missing". */
  default?: UiValue;
  /** Closed set for a string prop; anything else is an error the model can read. */
  oneOf?: string[];
  doc: string;
}

export interface UiRenderContext {
  /** Escape model-supplied text for markup. */
  esc(value: string): string;
  /** A scalar as escaped text. */
  text(value: UiValue): string;
  /** Markup for one nested component. */
  element(value: UiValue): string;
  /** Markup for a list of nested components. */
  children(value: UiValue): string;
  /** Refuse a value the prop types could not describe; the compiler adds the line. */
  fail(message: string): never;
}

/**
 * What a component that collects input contributes to a slate's form.
 *
 * The declaration sits beside the props, so the field the page posts and the markup the
 * props describe cannot drift: the compiler reads this, never the rendered HTML.
 */
export interface UiFormSpec {
  /** Prop holding the field name the answer is posted under. */
  nameProp: string;
  type: SlateSubmitFieldType;
  /** Prop whose text is the field's label in the submission record. */
  labelProp?: string;
  /** Prop holding the closed set of accepted values; a `select` field takes nothing else. */
  optionsProp?: string;
  required?: boolean;
}

export interface UiComponent {
  name: string;
  /** One line, shown in the prompt. */
  summary: string;
  /** Declaration order is positional-argument order. */
  props: UiPropSpec[];
  /** Set when the component collects input; it then runs in a live slate only. */
  form?: UiFormSpec;
  render(props: Record<string, UiValue>, ctx: UiRenderContext): string;
}

const TONES = ['info', 'warn', 'ok', 'danger'];

/**
 * The button and the status line of a form widget. The status is where the slate's submit
 * runtime writes what happened, so the reader never has to guess whether it was sent.
 */
function formActions(submit: UiValue, ctx: UiRenderContext): string {
  return (
    `<div class="ui-form-actions"><button type="submit" class="ui-form-send">${ctx.text(
      submit,
    )}</button>` + `<span class="ui-form-status" role="status"></span></div>`
  );
}

export const UI_COMPONENTS: UiComponent[] = [
  {
    name: 'Stack',
    summary: 'vertical group of components.',
    props: [{ name: 'children', type: 'elementList', required: true, doc: 'components, top to bottom' }],
    render: (props, ctx) => `<div class="ui-stack">${ctx.children(props.children as UiValue)}</div>`,
  },
  {
    name: 'Callout',
    summary: 'a short message, optionally titled.',
    props: [
      { name: 'text', type: 'string', required: true, doc: 'the message' },
      { name: 'tone', type: 'string', default: 'info', oneOf: TONES, doc: 'emphasis' },
      { name: 'title', type: 'string', doc: 'a bold lead-in' },
    ],
    render: (props, ctx) => {
      const title =
        typeof props.title === 'string' && props.title
          ? `<span class="ui-callout-title">${ctx.esc(props.title)}</span>`
          : '';
      return `<div class="ui-callout ui-callout-${props.tone as string}">${title}<p>${ctx.text(
        props.text as UiValue,
      )}</p></div>`;
    },
  },
  {
    name: 'Table',
    summary: 'a grid; each row is an array of cells, one per column.',
    props: [
      { name: 'columns', type: 'textList', required: true, doc: 'header cells' },
      { name: 'rows', type: 'array', required: true, doc: 'array of rows, each an array of cells' },
      { name: 'caption', type: 'string', doc: 'a title above the grid' },
    ],
    render: (props, ctx) => {
      const columns = props.columns as UiValue[];
      const rows = props.rows as UiValue[];
      const head = columns.map((cell) => `<th>${ctx.text(cell)}</th>`).join('');
      const body = rows
        .map((row, index) => {
          if (!Array.isArray(row)) return ctx.fail(`row ${index + 1} must be an array of cells`);
          return `<tr>${row.map((cell) => `<td>${ctx.text(cell)}</td>`).join('')}</tr>`;
        })
        .join('');
      const caption =
        typeof props.caption === 'string' && props.caption
          ? `<figcaption>${ctx.esc(props.caption)}</figcaption>`
          : '';
      return (
        `<figure class="ui-table">${caption}<div class="ui-table-scroll"><table>` +
        `<thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div></figure>`
      );
    },
  },
  {
    name: 'List',
    summary: 'a bulleted or numbered list.',
    props: [
      { name: 'items', type: 'textList', required: true, doc: 'the entries, in order' },
      { name: 'ordered', type: 'boolean', default: false, doc: 'number the entries' },
      { name: 'title', type: 'string', doc: 'a title above the list' },
    ],
    render: (props, ctx) => {
      const tag = props.ordered ? 'ol' : 'ul';
      const title =
        typeof props.title === 'string' && props.title
          ? `<div class="ui-list-title">${ctx.esc(props.title)}</div>`
          : '';
      const items = (props.items as UiValue[]).map((item) => `<li>${ctx.text(item)}</li>`).join('');
      return `<div class="ui-list">${title}<${tag}>${items}</${tag}></div>`;
    },
  },
  {
    name: 'KeyValue',
    summary: 'label/value pairs; each item is [label, value] or {label, value}.',
    props: [
      { name: 'items', type: 'array', required: true, doc: 'array of pairs' },
      { name: 'title', type: 'string', doc: 'a title above the pairs' },
    ],
    render: (props, ctx) => {
      const items = props.items as UiValue[];
      const pairs = items.map((item, index) => {
        if (Array.isArray(item)) {
          if (item.length !== 2) return ctx.fail(`item ${index + 1} must be [label, value]`);
          return item as [UiValue, UiValue];
        }
        if (item && typeof item === 'object' && !isElement(item)) {
          const object = item as UiObject;
          if ('label' in object && 'value' in object) {
            return [object.label as UiValue, object.value as UiValue] as [UiValue, UiValue];
          }
        }
        return ctx.fail(`item ${index + 1} must be [label, value] or {label, value}`);
      });
      const title =
        typeof props.title === 'string' && props.title
          ? `<div class="ui-kv-title">${ctx.esc(props.title)}</div>`
          : '';
      const body = pairs
        .map(([label, value]) => `<dt>${ctx.text(label)}</dt><dd>${ctx.text(value)}</dd>`)
        .join('');
      return `<div class="ui-kv">${title}<dl>${body}</dl></div>`;
    },
  },
  {
    name: 'Tabs',
    summary: 'labelled panels, each {label, content} with content a component; the first is open.',
    props: [
      { name: 'tabs', type: 'array', required: true, doc: 'array of {label, content}' },
    ],
    render: (props, ctx) => {
      const tabs = props.tabs as UiValue[];
      const body = tabs
        .map((tab, index) => {
          if (!tab || typeof tab !== 'object' || Array.isArray(tab) || isElement(tab)) {
            return ctx.fail(`tab ${index + 1} must be {label, content}`);
          }
          const object = tab as UiObject;
          if (typeof object.label !== 'string' || !object.label) {
            return ctx.fail(`tab ${index + 1} needs a label`);
          }
          if (object.content === undefined || object.content === null) {
            return ctx.fail(`tab ${index + 1} needs content`);
          }
          // A <details> panel: native open/closed, no script and no state to lose when the
          // transcript is rebuilt.
          return (
            `<details class="ui-tab"${index === 0 ? ' open' : ''}>` +
            `<summary>${ctx.esc(object.label)}</summary>` +
            `<div class="ui-tab-body">${ctx.element(object.content)}</div></details>`
          );
        })
        .join('');
      return `<div class="ui-tabs">${body}</div>`;
    },
  },
  {
    name: 'Choice',
    summary: 'a chooser: the reader picks one option, which is posted back as the answer.',
    props: [
      { name: 'label', type: 'string', required: true, doc: 'the question to answer' },
      { name: 'options', type: 'textList', required: true, doc: 'the answers to choose between' },
      { name: 'name', type: 'string', default: 'choice', doc: 'the field the answer is posted as' },
      { name: 'submit', type: 'string', default: 'Send', doc: 'the button text' },
    ],
    form: {
      nameProp: 'name',
      type: 'select',
      labelProp: 'label',
      optionsProp: 'options',
      required: true,
    },
    render: (props, ctx) => {
      const field = ctx.esc(props.name as string);
      const options = Array.isArray(props.options) ? (props.options as UiValue[]) : [];
      const choices = options
        .map(
          (option, index) =>
            `<label class="ui-choice"><input type="radio" name="${field}" value="${ctx.text(
              option,
            )}"${index === 0 ? ' required' : ''}><span>${ctx.text(option)}</span></label>`,
        )
        .join('');
      return (
        `<form class="ui-form" data-ui-form>` +
        `<span class="ui-form-label">${ctx.text(props.label as UiValue)}</span>` +
        `<div class="ui-form-choices">${choices}</div>` +
        formActions(props.submit, ctx) +
        '</form>'
      );
    },
  },
  {
    name: 'Ask',
    summary: 'a question the reader answers in their own words, posted back as one line.',
    props: [
      { name: 'label', type: 'string', required: true, doc: 'the question to answer' },
      { name: 'name', type: 'string', default: 'answer', doc: 'the field the answer is posted as' },
      { name: 'placeholder', type: 'string', default: '', doc: 'grey text in the empty box' },
      { name: 'submit', type: 'string', default: 'Send', doc: 'the button text' },
    ],
    form: { nameProp: 'name', type: 'text', labelProp: 'label', required: true },
    render: (props, ctx) => {
      const field = ctx.esc(props.name as string);
      const placeholder =
        typeof props.placeholder === 'string' && props.placeholder
          ? ` placeholder="${ctx.esc(props.placeholder)}"`
          : '';
      return (
        `<form class="ui-form" data-ui-form>` +
        `<label class="ui-form-label" for="ui-f-${field}">${ctx.text(props.label as UiValue)}</label>` +
        `<input class="ui-form-input" id="ui-f-${field}" name="${field}" type="text" autocomplete="off" required${placeholder}>` +
        formActions(props.submit, ctx) +
        '</form>'
      );
    },
  },
];

const BY_NAME = new Map(UI_COMPONENTS.map((component) => [component.name, component]));

/** The component a call names, or undefined — the compiler reports it with the line. */
export function uiComponent(name: string): UiComponent | undefined {
  return BY_NAME.get(name);
}

/** Every component name, for error messages. */
export function uiComponentNames(): string[] {
  return UI_COMPONENTS.map((component) => component.name);
}

function promptProps(component: UiComponent): string {
  return component.props
    .map((prop) => {
      const kind = prop.oneOf ? prop.oneOf.map((value) => JSON.stringify(value)).join('|') : prop.type;
      const fallback = prop.default === undefined ? '' : ` = ${JSON.stringify(prop.default)}`;
      return `${prop.name}${prop.required ? '' : '?'}: ${kind}${fallback}`;
    })
    .join(', ');
}

/**
 * The component list for the prompt, generated from the same declarations the renderer
 * uses. Positional arguments bind in the order the props are listed.
 */
export function uiPrompt(): string {
  return UI_COMPONENTS.map((component) => {
    const asks = component.form ? ' (collects input — runs in a live slate)' : '';
    return `- ${component.name}(${promptProps(component)}) — ${component.summary}${asks}`;
  }).join('\n');
}
