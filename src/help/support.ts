// THE ONE PLACE for how people reach support. Fill these in; while one is empty, that way of contact is not shown anywhere.
export const SUPPORT = {
  /** An email address, like the one you read every day. */
  email: '',
  /** A WhatsApp number with the country code and digits only, like 60 followed by the number. */
  whatsapp: '',
};

export interface SupportLink {
  label: string;
  href: string;
}

export function supportLinks(s: { email: string; whatsapp: string } = SUPPORT): SupportLink[] {
  const email = s.email.trim();
  const number = s.whatsapp.replace(/\D/g, '');
  return [
    ...(email ? [{ label: `Email ${email}`, href: `mailto:${email}` }] : []),
    ...(number ? [{ label: 'Message us on WhatsApp', href: `https://wa.me/${number}` }] : []),
  ];
}
