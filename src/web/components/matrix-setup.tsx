import { Button, Field, Input, Notice } from './ui';

export function MatrixSetup({
  fields,
  busy,
  error,
  unavailable,
  onField,
  onSubmit,
}: {
  fields: Record<string, string>;
  busy: boolean;
  error: string;
  unavailable: boolean;
  onField(name: string, value: string): void;
  onSubmit(event: React.FormEvent): void;
}) {
  const field = (name: string) => ({
    value: fields[name] ?? '',
    onChange: (event: React.ChangeEvent<HTMLInputElement>) => onField(name, event.target.value),
  });
  return (
    <form onSubmit={onSubmit}>
      {error && <Notice>{error}</Notice>}
      <Field
        label="Homeserver URL"
        hint="The client-server API base, for example https://matrix.example.org."
      >
        <Input type="url" pattern="https://.*" required autoFocus autoComplete="off" spellCheck={false} {...field('homeserverUrl')} />
      </Field>
      <Field
        label="Access token"
        hint="A token for the account Nod should speak as. It is encrypted when saved."
      >
        <Input type="password" autoComplete="off" required {...field('accessToken')} />
      </Field>
      <Field
        label="Allowed users"
        hint="Comma-separated Matrix user ids. Nod only answers these people, in DMs and in rooms it is in."
      >
        <Input required placeholder="@riley:example.org" spellCheck={false} autoComplete="off" {...field('allowedUserIds')} />
      </Field>
      <Field
        label="Rooms (optional)"
        hint="Leave blank to answer allowlisted people anywhere Nod is a member. Add room ids to narrow it to them."
      >
        <Input placeholder="!ops:example.org" spellCheck={false} autoComplete="off" {...field('roomIds')} />
      </Field>
      <div className="channel-wizard-actions">
        <Button type="submit" disabled={busy || unavailable}>
          {busy ? 'Verifying...' : 'Verify and save'}
        </Button>
      </div>
    </form>
  );
}
