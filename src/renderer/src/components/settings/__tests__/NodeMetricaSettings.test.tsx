import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { NodeMetricaSettings } from '../NodeMetricaSettings';

import type { SettingsData } from '@common/types';

vi.mock('react-i18next', async () => {
  const { default: locale } = await import('@common/locales/it.json');
  return {
    useTranslation: () => ({
      t: (key: string) =>
        key.split('.').reduce<unknown>((value, part) => (value && typeof value === 'object' ? Reflect.get(value, part) : undefined), locale) ?? key,
    }),
  };
});

const setup = (settings: SettingsData) => {
  const saved = vi.fn<(s: SettingsData) => void>();
  const Harness = () => {
    const [current, setCurrent] = useState(settings);
    return (
      <NodeMetricaSettings
        settings={current}
        setSettings={(s) => {
          saved(s);
          setCurrent(s);
        }}
      />
    );
  };
  render(<Harness />);
  return saved;
};

describe('NodeMetricaSettings', () => {
  it('saves the engine folder and the model, keeping the other settings', () => {
    const saved = setup({ language: 'it' } as SettingsData);

    fireEvent.change(screen.getByLabelText('Cartella del motore'), { target: { value: 'C:\\motore' } });
    fireEvent.change(screen.getByLabelText('Modello (fornitore/modello, vuoto = quello del motore)'), { target: { value: 'finto/demo' } });

    expect(saved).toHaveBeenLastCalledWith({ language: 'it', nodeMetrica: { engineDir: 'C:\\motore', model: 'finto/demo' } });
  });

  it('adds MCP server names', () => {
    const saved = setup({ language: 'it', nodeMetrica: { mcp: ['agent-lab-documenti'] } } as SettingsData);

    expect(screen.getByText('agent-lab-documenti')).toBeTruthy();
    const input = screen.getByPlaceholderText('agent-lab-documenti');
    fireEvent.change(input, { target: { value: 'agent-lab-immagini' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(saved).toHaveBeenLastCalledWith({ language: 'it', nodeMetrica: { mcp: ['agent-lab-documenti', 'agent-lab-immagini'] } });
  });
});
