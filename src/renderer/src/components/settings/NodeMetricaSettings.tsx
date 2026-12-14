import { useTranslation } from 'react-i18next';

import { Section } from '../common/Section';
import { Input } from '../common/Input';
import { ChipListInput } from '../common/ChipListInput';

import type { NodeMetricaSettings as NodeMetricaOptions, SettingsData } from '@common/types';

type Props = {
  settings: SettingsData;
  setSettings: (settings: SettingsData) => void;
};

type TextField = 'engineDir' | 'nodePath' | 'model' | 'copioneFile';

const TEXT_FIELDS: { field: TextField; placeholder: string }[] = [
  { field: 'engineDir', placeholder: 'C:\\...\\NodeMetrica-Agente' },
  { field: 'nodePath', placeholder: 'node' },
  { field: 'model', placeholder: 'ollama/... · zai/glm-4.5-flash · finto/demo' },
  { field: 'copioneFile', placeholder: 'C:\\...\\copione.json' },
];

export const NodeMetricaSettings = ({ settings, setSettings }: Props) => {
  const { t } = useTranslation();
  const current = settings.nodeMetrica ?? {};

  const update = (changes: Partial<NodeMetricaOptions>) => setSettings({ ...settings, nodeMetrica: { ...current, ...changes } });
  const servers = current.mcp ?? [];

  return (
    <Section id="general-nodemetrica" title={t('settings.nodeMetrica.title')}>
      <div className="space-y-4 px-4 py-5">
        <p className="text-xs text-text-muted">{t('settings.nodeMetrica.description')}</p>
        {TEXT_FIELDS.map(({ field, placeholder }) => (
          <Input
            key={field}
            label={t(`settings.nodeMetrica.${field}`)}
            aria-label={t(`settings.nodeMetrica.${field}`)}
            value={current[field] ?? ''}
            placeholder={placeholder}
            onChange={(event) => update({ [field]: event.target.value })}
            size="sm"
          />
        ))}
        <ChipListInput
          label={t('settings.nodeMetrica.mcp')}
          items={servers}
          onAdd={(name) => update({ mcp: [...servers, name] })}
          onRemove={(name) => update({ mcp: servers.filter((server) => server !== name) })}
          emptyLabel={t('settings.nodeMetrica.mcpEmpty')}
          placeholder="agent-lab-documenti"
        />
      </div>
    </Section>
  );
};
