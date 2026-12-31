const sidebar = document.getElementById('sidebar');
document.getElementById('menuBtn')?.addEventListener('click', () => sidebar.classList.toggle('open'));

document.getElementById('addEmployee')?.addEventListener('click', () => {
  const toast = document.getElementById('toast');
  toast.textContent = 'Employee registration will be available in the next step.';
  toast.classList.add('show');
  window.setTimeout(() => toast.classList.remove('show'), 2600);
});

document.addEventListener('click', (event) => {
  if (window.innerWidth <= 700 && sidebar.classList.contains('open') && !sidebar.contains(event.target) && !event.target.closest('#menuBtn')) {
    sidebar.classList.remove('open');
  }
});
