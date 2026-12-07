async function sendMail({ to, subject, text }) {
  console.log('=== КОД ПОДТВЕРЖДЕНИЯ ДЛЯ', to, '===');
  console.log(subject, ':', text);
  return true;
}

module.exports = { sendMail }
