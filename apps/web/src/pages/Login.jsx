// pages/Login.jsx — the sign-in screen, shown only when the API runs with auth
// ON and we hold no valid token. Authentication is SSO: the API verifies an
// OIDC ID token against an administrator-configured identity provider and mints
// a session token. A production deployment hands users off to the IdP and posts
// the returned ID token here; for operability this screen also accepts an ID
// token directly (e.g. from your IdP's test console) plus the organization id.
import React, { useState } from 'react';
import { useSession } from '../SessionContext.jsx';
import { PageHeader, ErrorBox, Mono } from '../components/ui.jsx';

export default function Login() {
  const { signInOidc } = useSession();
  const [organizationId, setOrganizationId] = useState('');
  const [idToken, setIdToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const submit = async () => {
    setError(null);
    if (!organizationId.trim() || !idToken.trim()) {
      setError(new Error('Both an organization id and an OIDC ID token are required.'));
      return;
    }
    setBusy(true);
    try {
      await signInOidc({ organizationId: organizationId.trim(), idToken: idToken.trim() });
      // On success the session token is stored and the provider re-resolves,
      // swapping this screen for the console automatically.
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto flex min-h-screen max-w-lg flex-col justify-center px-5 py-10">
      <PageHeader eyebrow="Sign in" title="Migration Assurance">
        This deployment requires single sign-on. Authenticate with your identity
        provider and exchange the resulting OIDC ID token for a session.
      </PageHeader>

      <div className="mb-4"><ErrorBox error={error} /></div>

      <div className="card space-y-5 p-6">
        <div>
          <label className="label" htmlFor="org">Organization id</label>
          <input id="org" className="input input-mono" placeholder="org_…"
            value={organizationId} onChange={(e) => setOrganizationId(e.target.value)} autoFocus />
          <div className="hint">The organization whose identity provider issued your token.</div>
        </div>
        <div>
          <label className="label" htmlFor="idt">OIDC ID token</label>
          <textarea id="idt" rows={5} className="input-mono" placeholder="eyJhbGciOi…"
            value={idToken} onChange={(e) => setIdToken(e.target.value)} />
          <div className="hint">A signed ID token (JWT) from your configured provider.</div>
        </div>
        <button className="btn-primary w-full" onClick={submit} disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
        <p className="text-xs text-slate-500">
          No token yet? Your administrator configures the provider via{' '}
          <Mono>POST /api/organizations/:id/identity-providers</Mono>. The API verifies the
          issuer, audience, and signature it was told to trust — never values from this form.
        </p>
      </div>
    </div>
  );
}
