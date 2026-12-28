// Student pages offered as one-tap links in every email link tool: the
// Inbox's Email Builder (conversation-panel.js) and the campaign /
// automation / flow email block editor (block-editor-client.js).
// To add a page, add one line here -- every link tool picks it up.
window.PRA_STUDENT_PAGES = [
  { label: '10 Move Quiz', url: 'https://go.pacificrimathletics.com/quiz' },
  { label: '10 Move Quiz 2', url: 'https://go.pacificrimathletics.com/quiz2' },
  { label: 'Week 1 Homework', url: 'https://go.pacificrimathletics.com/homework' },
  { label: 'Week 1 Homework – Level 2', url: 'https://go.pacificrimathletics.com/homework2' },
  { label: 'Week 1 Homework – Level 3', url: 'https://go.pacificrimathletics.com/homework3' },
  { label: 'Big Picture Intake', url: 'https://go.pacificrimathletics.com/intake' },
  // Low-ticket access pages. `access` = the contact field holding that buyer's
  // private link; the Inbox puts that one in when they have it (Lee, 2026-12-27).
  { label: 'Handstand Protocol – Access', url: 'https://www.pacificrimathletics.com/handstand-challenge-access', access: 'hcAccessUrl' },
  { label: 'Foundation Protocol – Access', url: 'https://www.pacificrimathletics.com/online-foundation-access', access: 'jsAccessUrl' },
  { label: 'Gym Master Session – Access', url: 'https://www.pacificrimathletics.com/gym-master-session-access', access: 'ssAccessUrl' },
  // One tap puts BOTH app links in (Lee, 2026-12-22).
  { label: 'PRA App – Apple + Android', url: 'https://apps.apple.com/us/app/pacific-rim-athletics-app/id6799860403  https://play.google.com/store/apps/details?id=com.pacificrimathleticsapp.app', links: [{ label: 'iPhone (App Store)', url: 'https://apps.apple.com/us/app/pacific-rim-athletics-app/id6799860403' }, { label: 'Android (Google Play)', url: 'https://play.google.com/store/apps/details?id=com.pacificrimathleticsapp.app' }] },
  { label: 'PRA App – Apple', url: 'https://apps.apple.com/us/app/pacific-rim-athletics-app/id6799860403' },
  { label: 'PRA App – Android', url: 'https://play.google.com/store/apps/details?id=com.pacificrimathleticsapp.app' },
];
