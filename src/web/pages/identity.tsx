import type { ReactNode } from 'react';
import type { IdentityView } from '../../shared/identity';
import { Button, Loading, Notice } from '../components/ui';
import { usePageData } from '../hooks/use-page-data';
import { formatDateTime, useDateFormat } from '../lib/date-format';

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="identity-field">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function Identity() {
  const { data, error, refresh } = usePageData<IdentityView>('/api/identity');
  const format = useDateFormat();
  if (error)
    return (
      <div className="identity-settings">
        <Notice>
          Could not load the agent identity. {error}
          <Button variant="outline" onClick={() => void refresh()}>
            Try again
          </Button>
        </Notice>
      </div>
    );
  if (!data) return <Loading />;
  const document = data.document;
  const voice = document.voice;
  return (
    <div className="identity-settings">
      <p className="identity-readonly">
        Read-only. Your agent can propose an identity change, and you approve it before it takes
        effect. Editing here lands in a later issue.
      </p>
      <dl className="identity-fields">
        <Field label="Name">{document.name}</Field>
        <Field label="Role">{document.role}</Field>
        <Field label="Summary">{document.summary}</Field>
        <Field label="Voice">
          {voice.tone.join(', ')} · {voice.formality} · humor {voice.humor} · {voice.verbosity}
          {voice.avoid.length ? ` · avoids ${voice.avoid.join(', ')}` : ''}
        </Field>
        <Field label="Values">
          <ul>
            {document.values.map((value, index) => (
              <li key={`${index}-${value}`}>{value}</li>
            ))}
          </ul>
        </Field>
        {document.boundaries.length > 0 && (
          <Field label="Boundaries">
            <ul>
              {document.boundaries.map((boundary, index) => (
                <li key={`${index}-${boundary}`}>{boundary}</li>
              ))}
            </ul>
          </Field>
        )}
        {document.background && <Field label="Background">{document.background}</Field>}
        {document.working_style.length > 0 && (
          <Field label="Working style">
            <ul>
              {document.working_style.map((style, index) => (
                <li key={`${index}-${style}`}>{style}</li>
              ))}
            </ul>
          </Field>
        )}
        {document.notes && <Field label="Notes">{document.notes}</Field>}
      </dl>
      <p className="identity-meta">
        Version {data.version} · Updated{' '}
        <time dateTime={data.updatedAt}>{formatDateTime(data.updatedAt, format)}</time>
      </p>
    </div>
  );
}
