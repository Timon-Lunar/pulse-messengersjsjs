async function sendMail({ to, subject, text }) {
  const host = 'api.' + 'brevo.com';
  const res = await fetch(`https://${host}/v3/smtp/email`, {
    method: 'POST',
    headers: {
      'api-key': process.env.BREVO_API_KEY,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      sender: { name: 'Pulse', email: process.env.SMTP_USER },
      to: [{ email: to }],
      subject,
      textContent: text,
    }),
  });
  if (!res.ok) throw new Error(await res.text());
  return true;
}

module.exports = { sendMail };


