const googleLogin = document.getElementById('googleLogin');
const toast = document.getElementById('toast');

googleLogin?.addEventListener('click', () => {
  window.location.href = '/auth/google';
});

document.querySelectorAll('#helpLink, #supportLink').forEach((link) => {
  link.addEventListener('click', (event) => {
    event.preventDefault();
    toast.textContent = 'Contact support will be available soon.';
    toast.classList.add('show');
    window.setTimeout(() => toast.classList.remove('show'), 2400);
  });
});
