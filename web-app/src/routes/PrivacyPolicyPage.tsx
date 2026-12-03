import { Link } from 'react-router-dom';
import { LegalLayout } from '../components/LegalLayout';
import { useConsentBannerEnabled } from '../lib/consent';

const CONTACT_EMAIL = 'support@shackyapps.in';

/**
 * Public, unauthenticated route (see App.tsx) -- required to be reachable
 * without logging in both by Google Cloud's OAuth consent screen
 * verification (Privacy Policy URL field) and by Facebook's app review
 * (Data Deletion / Privacy Policy URL field). Content lives here as a
 * normal page rather than a static file so it renders through the same
 * SPA shell/theme as everything else.
 */
export function PrivacyPolicyPage() {
  const consentMode = useConsentBannerEnabled();

  return (
    <LegalLayout title="StreamBird Privacy Policy" updated="Last updated: November 19, 2026">

        <p>
          StreamBird ("StreamBird", "we", "us") is a multi-platform live-streaming
          service operated by ShackyApps. This policy explains what information we
          collect, how we use it, and how to reach us with questions or requests.
        </p>

        <h2>1. Information we collect</h2>
        <ul>
          <li>
            <strong>Account information:</strong> your email address, and a display
            name if you provide one. We use email-based magic-code sign-in and,
            optionally, "Sign in with Google" -- in both cases, your email address
            is the identity on your account.
          </li>
          <li>
            <strong>Brand files (paid plans):</strong> logos, wallpapers and pictures you choose to upload to your
            Brand library are stored privately in Cloudflare R2 object storage, in your account only, until you
            delete them. On the Free plan these stay in your own browser instead.
          </li>
          <li>
            <strong>Mobile number:</strong> when you sign up we ask for a mobile number so our team can reach you about
            your account and setup. We do not use it for marketing or share it.
          </li>
          <li>
            <strong>Connected platform credentials:</strong> when you connect a
            destination (e.g. YouTube, Twitch), we store the OAuth access/refresh
            tokens or stream key needed to publish your broadcast there. These are
            encrypted at rest (AES-256-GCM) and are only ever decrypted server-side,
            in memory, to make the specific API calls your account's actions
            require.
          </li>
          <li>
            <strong>Stream metadata:</strong> titles, descriptions, scheduled times,
            and delivery status for streams you create.
          </li>
          <li>
            <strong>Camera and microphone media:</strong> when you or your invited
            guests use the live studio, audio/video is relayed in real time to
            composite and broadcast your stream. We do not record or retain this
            media ourselves once a stream ends, beyond whatever recording, if any,
            the destination platform you're broadcasting to keeps on its own side.
          </li>
          <li>
            <strong>Basic technical logs</strong> (IP address, timestamps, error
            traces) for operating and securing the service.
          </li>
        </ul>

        <h2>2. How we use this information</h2>
        <p>
          We use the information above strictly to operate StreamBird: authenticate
          you, publish your broadcast to the destinations you've chosen, show you
          your own stream history and status, and keep the service secure and
          reliable. We do not sell your information, and we do not use it for
          advertising.
        </p>
        <p data-testid="privacy-support-access">
          <strong>Support access:</strong> authorised StreamBird support staff may
          access an account to resolve an issue, and may change its settings when
          that helps. They cannot make payments, change your sign-in details, connect
          or disconnect your channels, or go live as you. Every such access is logged.
        </p>

        <h2>3. Google user data ("Limited Use")</h2>
        <p>
          If you connect a Google Account to StreamBird (for sign-in, or to publish
          to YouTube), StreamBird's use and transfer of information received from
          Google APIs adheres to the{' '}
          <a
            href="https://developers.google.com/terms/api-services-user-data-policy"
            target="_blank"
            rel="noopener noreferrer"
          >
            Google API Services User Data Policy
          </a>
          , including the Limited Use requirements. We request only the scopes
          needed for the feature you're using (basic profile/email for sign-in; the
          YouTube scope only if you explicitly connect a YouTube destination), we
          never use this data for advertising, and we never allow humans to read
          this data except as needed for security, legal compliance, or with your
          explicit consent to investigate a support request you raised.
        </p>

        <h3>YouTube permission</h3>
        <p>
          Connecting a YouTube channel asks for one Google permission:{' '}
          <code>https://www.googleapis.com/auth/youtube.force-ssl</code> ("See, edit, and
          permanently delete your YouTube videos, ratings, comments and captions"). It is
          the narrowest permission that allows creating and running a live broadcast. We use it
          only to create the live broadcast and stream for the event you set up, update its
          title, description, privacy, start time and thumbnail, start and end it, read its
          status and current viewer count, read the live chat messages of the broadcast you are streaming so you can see
          them in the studio and choose to show one on screen (shown to you only while you are live, never stored by StreamBird),
          delete a scheduled broadcast StreamBird itself created if you cancel it, and
          read your channel's name so you can see which channel is connected. We do
          not post, reply to, moderate or delete comments, change captions or ratings, or upload, edit or delete
          videos you already have. "Sign in with Google" asks only for your basic profile and
          email (<code>openid</code>, <code>email</code>, <code>profile</code>). You can revoke
          access at any time by disconnecting the channel in StreamBird, or from your Google
          Account's security settings.
        </p>

        <h2 id="cookies">Cookies, analytics and similar storage</h2>
        <ul>
          <li>
            <strong>Essential (always on):</strong> a sign-in session cookie (<code>sb_session</code>) and short-lived
            cookies used while you connect Google, Facebook or another platform. Your browser also keeps your studio
            layout, logo and lower-third texts in local storage so they survive a reload. The service cannot work
            without these, so they do not need consent.
          </li>
          {consentMode ? (
            <li>
              <strong>Analytics (only if you accept):</strong> Google Analytics, which tells us which pages are used.
              It is not loaded at all until you press Accept in the cookie banner, and it never loads if you press
              Reject or do not answer. You can change your choice any time with the "Cookie settings" link at the
              bottom of the page.
            </li>
          ) : (
            <li>
              <strong>Analytics:</strong> we use Google Analytics to see which pages are used, so we can improve
              StreamBird. It sets its own cookies and sends page-visit information to Google. You can block it with
              your browser's privacy settings or a tracking-protection extension, or tell us at{' '}
              <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> if you have a concern.
            </li>
          )}
          <li>We do not use advertising or marketing cookies.</li>
        </ul>

        <h2>4. Sharing</h2>
        <p>
          We share stream media and metadata with the destination platforms you
          explicitly choose to publish to (e.g. YouTube, Twitch) -- that is the
          entire function of the service. We do not otherwise share your
          information with third parties, except where required by law.
        </p>

        <h2>Your rights and how to reach us</h2>
        <p>
          Wherever you live, you can ask us to show you the information we hold about you, correct it, or delete it,
          and you can object to analytics tracking at any time. Where GDPR applies (EU/UK) you also have the rights to
          object to or restrict processing and to data portability, and the right to complain to your data protection
          authority. Under India's Digital Personal Data Protection Act you can nominate someone to act for you and
          raise a grievance with us first. For any of this, email{' '}
          <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> (ShackyApps, Grievance contact); we reply within 30
          days.
        </p>

        <h2>5. Data retention and deletion</h2>
        <p>
          We retain your account and stream history for as long as your account is
          active. You can delete your account and associated data yourself at any
          time (see "Deleting your account and data" below), or ask us to by emailing{' '}
          <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>; we will delete
          your account record, connected-platform credentials, and stream history
          within 30 days, except where we're required to retain limited records for
          legal or security purposes.
        </p>
        <p>
          You can disconnect a connected platform at any time from the Destinations
          page. When you do, we delete the credentials we stored for it (the
          encrypted tokens or stream key) and, for YouTube, we also revoke
          StreamBird's access with Google. Facebook does not let an app revoke a
          Page access token on its own, so after disconnecting a Facebook Page you
          can also remove StreamBird under "Business Integrations" in your
          Facebook settings. The history of streams you already ran is kept.
        </p>

        <h2 id="delete-account">Deleting your account and data</h2>
        <p>
          Log in, open <strong>Account</strong> and choose <strong>Delete account</strong> (in the browser or in the StreamBird app). We email you a
          6-digit code to confirm it is you, and the deletion takes effect immediately. If you cannot log in, email{' '}
          <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a> from your account address and we do it for you within 30 days. The steps, and
          exactly what is deleted, are on the public page <Link to="/delete-account">Delete your StreamBird account and data</Link>.
        </p>
        <ul>
          <li>
            <strong>Deleted:</strong> your sign-in, email address and mobile number. If you own the account (a personal account, or you are the only
            admin of a company), also the whole account: connected-platform tokens and stream keys (and for YouTube we ask Google to revoke StreamBird&apos;s
            access), brand kits and uploaded files, presets, scheduled streams, guest invites, stream history, and your autopay is cancelled. Other people on a company
            account lose access and are told by email. A team member deleting their own account leaves the company&apos;s data in place.
          </li>
          <li>
            <strong>Kept:</strong> payment records (amount, date, payment reference) that accounting and tax law require us to keep, with no name or
            email, attached to an anonymous account record. Copies in routine backups are overwritten within 30 days and are not restored for a deleted
            account.
          </li>
          <li>
            <strong>Not ours to delete:</strong> broadcasts already published on YouTube, Facebook or Twitch stay on those platforms; delete them there.
          </li>
        </ul>

        <h2>6. Security</h2>
        <p>
          Connected-platform credentials are encrypted at rest. Access to
          production systems is restricted to the operators of StreamBird. No
          method of transmission or storage is 100% secure, but we take reasonable
          measures to protect your information.
        </p>

        <h2>7. Children's privacy</h2>
        <p>StreamBird is not directed at children under 13, and we do not knowingly collect information from them.</p>

        <h2>8. Changes to this policy</h2>
        <p>
          We may update this policy from time to time. Material changes will be
          reflected by updating the "Last updated" date above.
        </p>

        <h2>9. Contact</h2>
        <p>
          Questions, requests, or concerns about this policy can be sent to{' '}
          <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
        </p>

    </LegalLayout>
  );
}
