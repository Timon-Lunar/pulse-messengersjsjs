async function sendMail({ to, subject, text }) {
  const host = 'api.' + 'brevo.com';
  const headers = {
    'api-key': process.env.BREVO_API_KEY,
    'content-type': 'application/json',
  };

  await fetch(`https://${host}/v3/smtp/blockedContacts/${encodeURIComponent(to)}`, {
    method: 'DELETE',
    headers,
  }).catch(() => {});

  const res = await fetch(`https://${host}/v3/smtp/email`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      sender: { name: 'Kivo', email: process.env.SMTP_USER },
      to: [{ email: to }],
      subject,
      textContent: text,
    }),
  });
  if (!res.ok) throw new Error(await res.text());
  return true;
}

module.exports = { sendMail };



