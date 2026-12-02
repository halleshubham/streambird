// Share links for a guest invite (Email, WhatsApp). Plain links the host's own devices handle; nothing is sent by StreamBird.

export interface InviteShareLinks {
  email: string;
  whatsapp: string;
}

/** The invite message. A password is never put in it: the host sends that separately. */
export function inviteMessage(url: string, title: string, passwordProtected: boolean): string {
  const lines = [`Join "${title}" on StreamBird as a guest:`, url];
  if (passwordProtected) lines.push('', 'You will need a password to join. I will send it to you separately.');
  return lines.join('\n');
}

export function inviteShareLinks(url: string, title: string, passwordProtected = false): InviteShareLinks {
  const body = inviteMessage(url, title, passwordProtected);
  return {
    email: `mailto:?subject=${encodeURIComponent(`Join "${title}" as a guest`)}&body=${encodeURIComponent(body)}`,
    whatsapp: `https://wa.me/?text=${encodeURIComponent(body)}`,
  };
}

/** "Up to 2 guests at a time on your plan" (display only: the server enforces the limit). */
export function guestCapacityNote(maxGuests: number | null | undefined): string | null {
  if (typeof maxGuests !== 'number' || !Number.isFinite(maxGuests) || maxGuests < 1) return null;
  return `Up to ${maxGuests} ${maxGuests === 1 ? 'guest' : 'guests'} at a time on your plan`;
}
