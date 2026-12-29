// Student pages offered as one-tap links in every email link tool: the
// Inbox's Email Builder (conversation-panel.js) and the campaign /
// automation / flow email block editor (block-editor-client.js).
// To add a page, add one line here -- every link tool picks it up.
window.PRA_STUDENT_PAGES = [
  // Low-ticket access pages (Lee, 2026-12-27). The Inbox and emails swap in
  // that buyer's own private link when they have one (inbox_backend.js ACCESS_PAGES).
  { label: 'Handstand Protocol – Access', url: 'https://www.pacificrimathletics.com/handstand-challenge-access' },
  { label: 'Foundation Protocol – Access', url: 'https://www.pacificrimathletics.com/online-foundation-access' },
  { label: 'Gym Master Session – Access', url: 'https://www.pacificrimathletics.com/gym-master-session-access' },
  { label: '10 Move Quiz', url: 'https://www.pacificrimathletics.com/10-move-quiz' },
  { label: '10 Move Quiz 2', url: 'https://www.pacificrimathletics.com/10-move-quiz-2' },
  { label: 'Week 1 Homework', url: 'https://www.pacificrimathletics.com/homework' },
  { label: 'Week 1 Homework – Level 2', url: 'https://www.pacificrimathletics.com/homework-2' },
  { label: 'Week 1 Homework – Level 3', url: 'https://www.pacificrimathletics.com/homework-3' },
  { label: 'Big Picture Intake', url: 'https://www.pacificrimathletics.com/big-picture-intake' },
  // One tap puts BOTH app links in (Lee, 2026-12-22).
  { label: 'PRA App – Apple + Android', url: 'https://apps.apple.com/us/app/pacific-rim-athletics-app/id6799860403  https://play.google.com/store/apps/details?id=com.pacificrimathleticsapp.app', links: [{ label: 'iPhone (App Store)', url: 'https://apps.apple.com/us/app/pacific-rim-athletics-app/id6799860403' }, { label: 'Android (Google Play)', url: 'https://play.google.com/store/apps/details?id=com.pacificrimathleticsapp.app' }] },
  { label: 'PRA App – Apple', url: 'https://apps.apple.com/us/app/pacific-rim-athletics-app/id6799860403' },
  { label: 'PRA App – Android', url: 'https://play.google.com/store/apps/details?id=com.pacificrimathleticsapp.app' },
];
