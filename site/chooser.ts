// "Which plan is right for me?" as pure logic, so it can be tested without a page.
import { AVAILABILITY, type Availability } from './plans';

export type Question = 'use' | 'devices' | 'extras' | 'tech';
export type Answers = Partial<{ use: 'shop' | 'event'; devices: 'one' | 'many'; extras: 'yes' | 'no'; tech: 'yes' | 'no' }>;
export type PlanId = 'solo' | 'self' | 'hosted' | 'event-device' | 'event-self' | 'event-hosted';
export type Recommendation = {
  plan: PlanId;
  title: string;
  why: string;
  /** Set when the plan is not available yet, or something else is worth knowing. */
  note: string;
  cta: { label: string; href: string };
};

const needsServerQuestion = (a: Answers) => a.devices === 'many' || (a.use === 'shop' && a.extras === 'yes');

/** The questions to show for these answers, in order. */
export function questionsFor(a: Answers): Question[] {
  const q: Question[] = ['use'];
  if (!a.use) return q;
  q.push('devices');
  if (!a.devices) return q;
  if (a.use === 'shop' && a.devices === 'one') q.push('extras');
  if (needsServerQuestion(a)) q.push('tech');
  return q;
}

/** Null until the questions shown have all been answered. */
export function recommend(a: Answers, av: Availability = AVAILABILITY): Recommendation | null {
  if (questionsFor(a).some((q) => !a[q])) return null;
  const server = needsServerQuestion(a);
  const self = server && a.tech === 'yes';
  const guide = { label: 'Read the setup guide', href: `${av.githubUrl}/blob/master/docs/self-host.md` };
  const trial = { label: 'Start free trial', href: '#signup' };

  if (a.use === 'event') {
    const note = av.event ? '' : 'TenzPOS Event is coming soon. It is planned and not built yet.';
    const see = { label: 'See the Event version', href: '#event' };
    if (!server) return { plan: 'event-device', title: 'Event, on one device: free', why: 'One booth and one tablet or phone, with your data kept on it.', note, cta: see };
    if (self) return { plan: 'event-self', title: 'Event, self-hosted: free', why: 'Several devices on a server you run yourself.', note, cta: see };
    return { plan: 'event-hosted', title: 'Event, hosted by us: RM20 for 30 days', why: 'Up to 2 devices with no technical work. The pass does not renew by itself.', note, cta: see };
  }

  if (!server) {
    return {
      plan: 'solo',
      title: 'Solo: free',
      why: 'One counter on one device, with no server and nothing to pay.',
      note: av.solo ? '' : 'Solo is coming soon. Until then you can try the hosted plan free for 14 days, or host TenzPOS yourself.',
      cta: av.solo ? { label: 'Download the app', href: av.apkUrl } : trial,
    };
  }
  if (self) return { plan: 'self', title: 'Self-hosted: free', why: 'You can set up your own server, so there is no fee to us.', note: 'You look after hosting, backups and updates.', cta: guide };
  return { plan: 'hosted', title: 'Hosted by us: from RM348 a year', why: 'We run the server. Your tablets sync and you can check sales on your phone.', note: 'Free for 14 days, no card needed.', cta: trial };
}
