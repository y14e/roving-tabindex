import { addAttributeToken, restoreAttributes, saveAttributes } from '@y14e/attribute-utils';
import { focusElement, getActiveElement, getFocusables } from 'power-focusable';
import { DIRECTIONS } from './constants';
import { getCellInColumn, getCellsInRow } from './grid';
import { resolveOptions } from './options';
import type { Direction, RovingTabIndexOptions as Options } from './types';

export function createRovingTabIndex(
  container: Element,
  options: Partial<Options> = {},
): () => void {
  if (!(container instanceof Element)) {
    console.warn('Invalid container element');
    return () => {};
  }

  const instance = new RovingTabIndex(container, options);
  return () => instance.destroy();
}

class RovingTabIndex {
  static #initialized = new Set<Element>();

  #container: Element;
  #settings: Options;
  #focusables = new Set<Element>();
  #focusablesByFirstChar = new Map<string, Element[]>();
  #selectorFilter: (_: Element) => boolean;
  #controller: AbortController | null = null;
  #isDestroyed = false;

  constructor(container: Element, options: Partial<Options> = {}) {
    this.#container = container;
    this.#settings = resolveOptions(options);
    this.#selectorFilter = this.#createSelectorFilter();
    this.#initialize();
  }

  destroy(): void {
    if (this.#isDestroyed) {
      return;
    }

    this.#isDestroyed = true;
    this.#controller?.abort();
    this.#controller = null;

    for (const focusable of this.#focusables) {
      RovingTabIndex.#initialized.delete(focusable);
      restoreAttributes(focusable);
    }

    this.#focusables.clear();
    this.#focusablesByFirstChar.clear();
  }

  #initialize(): void {
    this.#update(getActiveElement());
    const container = this.#container;
    this.#controller = new AbortController();
    const { signal } = this.#controller;
    container.addEventListener('focusin', this.#onFocusIn, { signal });
    this.#settings.noMemory && container.addEventListener('focusout', this.#onFocusOut, { signal });
    container.addEventListener('keydown', this.#onKeyDown, { signal });
  }

  #onFocusIn = (event: Event): void => {
    if (!(event instanceof FocusEvent)) {
      return;
    }

    const { target } = event;
    target instanceof Element && this.#update(target);
  };

  #onFocusOut = (event: Event): void => {
    if (!(event instanceof FocusEvent)) {
      return;
    }

    const target = event.relatedTarget;
    (target instanceof Element && this.#focusables.has(target)) || this.#update();
  };

  #onKeyDown = (event: Event): void => {
    if (!(event instanceof KeyboardEvent)) {
      return;
    }

    const { isComposing, key, altKey, ctrlKey, metaKey, shiftKey } = event;

    if (isComposing) {
      return;
    }

    const direction = this.#getDirection();
    const isGrid = direction === 'grid';

    if ((!(isGrid && ['End', 'Home'].includes(key)) && ctrlKey) || altKey || metaKey) {
      return;
    }

    const isBoth = direction === 'both';
    const is2D = isGrid || isBoth;
    const isHorizontal = direction === 'horizontal';
    const isLtr = getComputedStyle(this.#container).direction === 'ltr';
    const { typeahead, wrap } = this.#settings;

    if (
      ![
        'End',
        'Home',
        ...(is2D
          ? ['ArrowLeft', 'ArrowUp']
          : [`Arrow${isHorizontal ? (isLtr ? 'Left' : 'Right') : 'Up'}`]),
        ...(is2D
          ? ['ArrowRight', 'ArrowDown']
          : [`Arrow${isHorizontal ? (isLtr ? 'Right' : 'Left') : 'Down'}`]),
      ].includes(key)
    ) {
      if (!typeahead || !/^\S$/u.test(key) || !this.#focusablesByFirstChar.has(key.toUpperCase())) {
        return;
      }
    } else if (shiftKey) {
      return;
    }

    const candidates = this.#getFocusables().filter((v) => this.#focusables.has(v));
    const active = getActiveElement();

    if (!(active instanceof Element)) {
      return;
    }

    if (!candidates.includes(active)) {
      return;
    }

    event.preventDefault();
    let newIndex: number;
    const activeIndex = candidates.indexOf(active);
    let target = candidates;

    switch (key) {
      case 'End':
      case 'Home': {
        const rawIndex = key === 'End' ? -1 : 0;

        if (isGrid && !ctrlKey) {
          const cell = this.#getCellsInRow().at(rawIndex);
          newIndex = cell ? candidates.indexOf(cell) : activeIndex;
          break;
        }

        newIndex = rawIndex;
        break;
      }
      case 'ArrowLeft':
      case 'ArrowUp':
      case 'ArrowRight':
      case 'ArrowDown': {
        // Not using includes() to type narrowing
        if ((key === 'ArrowUp' || key === 'ArrowDown') && isGrid) {
          const cell = this.#getCellInColumn(key, wrap);
          newIndex = cell ? candidates.indexOf(cell) : activeIndex;
          break;
        }

        if (isGrid) {
          target = this.#getCellsInRow();
        }

        const isPrevious = [isLtr ? 'ArrowLeft' : 'ArrowRight', 'ArrowUp'].includes(key);
        const rawIndex = (isGrid ? target.indexOf(active) : activeIndex) + (isPrevious ? -1 : 1);
        const { length } = target;
        newIndex = isPrevious
          ? !wrap
            ? Math.max(rawIndex, 0)
            : rawIndex
          : !wrap
            ? Math.min(rawIndex, length - 1)
            : rawIndex % length;
        break;
      }
      default: {
        // Typeahead
        const focusablesByFirstChar = new Set(
          this.#focusablesByFirstChar.get(key.toUpperCase()) ?? [],
        );
        target = candidates.filter((v) => focusablesByFirstChar.has(v));
        const afterIndex = target.findIndex((v) => candidates.indexOf(v) > activeIndex);
        newIndex = Math.max(afterIndex, 0);
      }
    }

    const focusable = target.at(newIndex);
    focusable && focusElement(focusable);
  };

  #update(active?: Element | null): void {
    const current = new Set(this.#getFocusables());

    // Removed
    for (const focusable of this.#focusables) {
      if (current.has(focusable)) {
        continue;
      }

      RovingTabIndex.#initialized.delete(focusable);
      restoreAttributes(focusable);
      this.#focusables.delete(focusable);

      for (const [key, focusables] of this.#focusablesByFirstChar) {
        const index = focusables.indexOf(focusable);

        if (index >= 0) {
          focusables.splice(index, 1);
          focusables.length || this.#focusablesByFirstChar.delete(key);
        }
      }
    }

    const { navigationOnly, noStart, typeahead } = this.#settings;

    // Added
    for (const focusable of current) {
      if (this.#focusables.has(focusable)) {
        continue;
      }

      if (RovingTabIndex.#initialized.has(focusable)) {
        console.warn('Skipping duplicate initialization:', focusable);
        continue;
      }

      this.#focusables.add(focusable);
      RovingTabIndex.#initialized.add(focusable);

      if (!navigationOnly) {
        saveAttributes(focusable, 'tabindex');
        focusable.setAttribute('tabindex', '-1');
      }

      if (!typeahead) {
        continue;
      }

      // Typeahead
      const char = focusable.textContent?.match(/^\s*(\S)/u)?.[1]?.toUpperCase();
      const value = focusable.ariaKeyShortcuts?.trim();
      const keys = new Set(
        value
          ? value
              .split(/\s+/)
              .filter((v) => /^\S$/u.test(v))
              .map((v) => v.toUpperCase())
          : [],
      );

      if (char) {
        keys.add(char);
        saveAttributes(focusable, 'aria-keyshortcuts');
        addAttributeToken(focusable, 'aria-keyshortcuts', char, { caseInsensitive: true });
      }

      for (const key of keys) {
        const focusables = this.#focusablesByFirstChar.get(key) ?? [];
        focusables.push(focusable);
        this.#focusablesByFirstChar.set(key, focusables);
      }
    }

    if (!navigationOnly) {
      if (active && this.#focusables.has(active)) {
        for (const focusable of this.#focusables) {
          focusable.setAttribute('tabindex', focusable === active ? '0' : '-1');
        }

        return;
      }

      [...this.#focusables].forEach((focusable, i) => {
        focusable.setAttribute('tabindex', !i && !noStart ? '0' : '-1');
      });
    }
  }

  #createSelectorFilter(): (_: Element) => boolean {
    const { selector } = this.#settings;
    return (element) =>
      !selector || [...this.#container.querySelectorAll(selector)].includes(element);
  }

  #getDirection(): Direction {
    const { direction } = this.#settings;

    if (typeof direction === 'string') {
      return direction;
    }

    const d = direction();
    return DIRECTIONS.includes(d) ? d : 'both';
  }

  #getFocusables(): Element[] {
    return getFocusables(this.#container, {
      composed: true,
      filter: this.#selectorFilter,
      skipNegativeTabIndexCheck: !this.#settings.navigationOnly,
      skipVisibilityCheck: true,
    });
  }

  #getCellInColumn(key: 'ArrowUp' | 'ArrowDown', isWrap: boolean): Element | null {
    return getCellInColumn(this.#getFocusables(), key, isWrap);
  }

  #getCellsInRow(): Element[] {
    const active = getActiveElement();
    return active instanceof Element ? getCellsInRow(this.#getFocusables(), active) : [];
  }
}

export type { Options as RovingTabIndexOptions };
