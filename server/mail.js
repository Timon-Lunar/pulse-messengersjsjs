async function sendMail({ to, subject, text }) {
  console.log('=== CODE FOR', to, ':', text, '===');
  return true;
}

module.exports = { sendMail };

