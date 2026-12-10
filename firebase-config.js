// Firebase Web config 可放在前端；請勿放入 Firebase Admin SDK 私密金鑰。
window.TUTORFLOW_FIREBASE_CONFIG = {
  apiKey: 'AIzaSyDE4IWus705zHS6QHb9RmMOiQnZYGj2Y14',
  authDomain: 'turtorflow.firebaseapp.com',
  projectId: 'turtorflow',
  storageBucket: 'turtorflow.firebasestorage.app',
  messagingSenderId: '587503632857',
  appId: '1:587503632857:web:baa88d16c9012717da19c8',
  measurementId: 'G-Z7E6HQ1YPL'
};

// LINE Developers → LIFF App 的 LIFF ID；此設定不需要登入或個人資料權限。
window.TUTORFLOW_LIFF_ID = '2012741223-NOSRPMAp';

// Public timetable for the existing ?mode=public URL. The Worker uses its own TEACHER_UID binding.
window.TUTORFLOW_PUBLIC_TEACHER_UID = 'Gt8LnIg2RHNLIdVIYGiI5YomyWK2';

// HTTPS origin of the dedicated account-admin Worker. Its credentials are Worker secrets.
window.TUTORFLOW_ACCOUNT_ADMIN_URL = '';

// Optional HTTPS origin of the validated availability publisher Worker.
window.TUTORFLOW_AVAILABILITY_PUBLISHER_URL = '';

// Optional HTTPS origin of the owner's LINE Bot Worker for web monthly billing (owner UID only).
window.TUTORFLOW_MONTHLY_LINE_URL = 'https://tutor-line-reply.naco727.workers.dev';
