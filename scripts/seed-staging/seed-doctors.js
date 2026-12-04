#!/usr/bin/env node
/**
 * STAGING ONLY. Populates staging with test doctors (and one test patient) by
 * driving the platform's REAL HTTP workflow, step by step, exactly as a real
 * doctor and a real admin would:
 *
 *   1. POST /api/auth/signup                       (doctor signs up)
 *   2. GET  /api/auth/verify-email?token=...       (the email verification link, read
 *                                                   from the DB because seed email is off)
 *   3. POST /api/auth/login
 *   4. POST /api/doctor/profile                    (profile, licence, degree, clinic)
 *   5. PUT  /api/doctor/auth-info  (multipart)     (profile picture + specialty)
 *   6. POST /api/doctor/verification/submit
 *   7. POST /api/doctor/verification/:id/documents (licence, degree, government ID)
 *   8. POST /api/admin/verification/:id/approve    (an admin approves; this creates
 *                                                   the wallet + subscription)
 *   9. POST /api/doctor/:id/pricing  and  POST /api/doctor/:id/availability
 *
 * It must run against a PRIVATE seed instance of the backend whose SMTP is
 * pointed at a dead address, so no email is ever sent (see run-seed.sh).
 * It refuses to run when NODE_ENV=production or against a public URL.
 *
 * Env:
 *   SEED_API          base URL of the private seed backend (http://cosmic_seed_backend:5000)
 *   SEED_COUNT        number of bulk doctors (default 520)
 *   SEED_PASSWORD     password for every seeded account
 *   SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD   staging admin that approves doctors
 *   SEED_PHOTOS_DIR   folder with men/<n>.jpg and women/<n>.jpg portraits
 *   DB_*              the staging database (to read signup OTPs)
 */
const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const API = process.env.SEED_API || 'http://cosmic_seed_backend:5000';
const COUNT = Number(process.env.SEED_COUNT || 520);
const PASSWORD = process.env.SEED_PASSWORD;
const ADMIN_EMAIL = process.env.SEED_ADMIN_EMAIL;
const ADMIN_PASSWORD = process.env.SEED_ADMIN_PASSWORD;
const PHOTOS = process.env.SEED_PHOTOS_DIR || '/seed/photos';
const ONLY = process.env.SEED_ONLY || 'all'; // all | test-accounts | bulk
const START = Number(process.env.SEED_START || 0);
const DOMAIN = 'seed.cosmicforge.test';

if (process.env.NODE_ENV === 'production') throw new Error('Refusing to seed in production.');
if (!/^http:\/\/(cosmic_seed_backend|localhost|127\.0\.0\.1)(:\d+)?$/.test(API)) {
  throw new Error(`Refusing to seed against ${API}: only the private seed backend is allowed.`);
}
for (const [k, v] of Object.entries({ SEED_PASSWORD: PASSWORD, SEED_ADMIN_EMAIL: ADMIN_EMAIL, SEED_ADMIN_PASSWORD: ADMIN_PASSWORD })) {
  if (!v) throw new Error(`${k} is required`);
}

// ---------------------------------------------------------------- sample data
const NAMES = {
  NG: {
    male: ['Adebayo', 'Chinedu', 'Emeka', 'Olumide', 'Ibrahim', 'Tunde', 'Ikechukwu', 'Babatunde', 'Musa', 'Obinna', 'Segun', 'Uche', 'Femi', 'Kelechi', 'Yusuf', 'Chukwuemeka', 'Oluwaseun', 'Abdullahi', 'Nnamdi', 'Damilola', 'Kunle', 'Ifeanyi', 'Sani', 'Gbenga', 'Chidi', 'Ayodele', 'Emmanuel', 'Daniel', 'Samuel', 'Victor'],
    female: ['Ngozi', 'Funmilayo', 'Aisha', 'Chiamaka', 'Folake', 'Adaeze', 'Bukola', 'Zainab', 'Nneka', 'Temitope', 'Amaka', 'Yetunde', 'Halima', 'Ifeoma', 'Kemi', 'Chioma', 'Titilayo', 'Hauwa', 'Uchenna', 'Omolara', 'Blessing', 'Esther', 'Grace', 'Joy', 'Mercy', 'Oluwakemi', 'Fatima', 'Ebele', 'Adunni', 'Ronke'],
    last: ['Okafor', 'Adeyemi', 'Okonkwo', 'Bello', 'Eze', 'Ogunleye', 'Nwosu', 'Abubakar', 'Olawale', 'Chukwu', 'Adebisi', 'Obi', 'Lawal', 'Nwachukwu', 'Afolabi', 'Ibe', 'Ojo', 'Uzor', 'Balogun', 'Okeke', 'Akinola', 'Danjuma', 'Onyeka', 'Fashola', 'Igwe', 'Oyelaran', 'Mohammed', 'Ekwueme', 'Adewale', 'Ogbonna'],
  },
  GH: {
    male: ['Kwame', 'Kofi', 'Kwabena', 'Yaw', 'Kwaku', 'Kojo', 'Kwesi', 'Nana', 'Fiifi', 'Ebo', 'Kobina', 'Selorm', 'Edem', 'Elikem', 'Mawuli'],
    female: ['Ama', 'Akosua', 'Abena', 'Adwoa', 'Afua', 'Yaa', 'Efua', 'Esi', 'Akua', 'Adjoa', 'Dzifa', 'Enyonam', 'Mawusi', 'Aseye', 'Naa'],
    last: ['Mensah', 'Owusu', 'Boateng', 'Asante', 'Osei', 'Agyeman', 'Appiah', 'Darko', 'Ofori', 'Addo', 'Quaye', 'Tetteh', 'Amponsah', 'Acheampong', 'Ansah'],
  },
};
const CITIES = {
  NG: ['Lagos', 'Abuja', 'Ibadan', 'Port Harcourt', 'Enugu', 'Kano', 'Benin City', 'Abeokuta', 'Jos', 'Owerri'],
  GH: ['Accra', 'Kumasi', 'Tamale', 'Takoradi', 'Cape Coast', 'Tema'],
};
const COUNTRY = {
  NG: { name: 'Nigeria', authority: 'Medical and Dental Council of Nigeria', prefix: 'MDCN', tz: 'Africa/Lagos', currency: 'NGN', phone: '+99980', fees: [8000, 10000, 15000, 20000, 25000, 35000] },
  GH: { name: 'Ghana', authority: 'Medical and Dental Council Ghana', prefix: 'MDC', tz: 'Africa/Accra', currency: 'GHS', phone: '+99924', fees: [150, 200, 250, 300, 400, 500] },
};
const UNIVERSITIES = {
  NG: ['University of Lagos', 'University of Ibadan', 'University of Nigeria, Nsukka', 'Obafemi Awolowo University', 'Ahmadu Bello University', 'University of Benin', 'Lagos State University'],
  GH: ['University of Ghana', 'Kwame Nkrumah University of Science and Technology', 'University of Cape Coast', 'University for Development Studies'],
};
// Specialty -> optional subspecialties
const SPECIALTIES = [
  ['General Practice', ['Family Medicine', 'Preventive Care']],
  ['Internal Medicine', ['Endocrinology', 'Infectious Diseases']],
  ['Cardiology', ['Interventional Cardiology', 'Heart Failure']],
  ['Dermatology', ['Cosmetic Dermatology', 'Paediatric Dermatology']],
  ['Paediatrics', ['Neonatology', 'Paediatric Cardiology']],
  ['Obstetrics and Gynaecology', ['Maternal-Fetal Medicine', 'Fertility']],
  ['Psychiatry', ['Child and Adolescent Psychiatry', 'Addiction Psychiatry']],
  ['Neurology', ['Stroke', 'Epilepsy']],
  ['Orthopaedics', ['Sports Medicine', 'Spine Surgery']],
  ['Ophthalmology', ['Retina', 'Glaucoma']],
  ['ENT (Otolaryngology)', ['Head and Neck', 'Rhinology']],
  ['Urology', ['Andrology', 'Urologic Oncology']],
  ['Oncology', ['Medical Oncology', 'Radiation Oncology']],
  ['Endocrinology', ['Diabetes', 'Thyroid Disorders']],
  ['Gastroenterology', ['Hepatology', 'Endoscopy']],
  ['Nephrology', ['Dialysis', 'Kidney Transplant']],
  ['Pulmonology', ['Asthma and COPD', 'Sleep Medicine']],
  ['Rheumatology', ['Autoimmune Disorders', 'Arthritis']],
  ['General Surgery', ['Laparoscopic Surgery', 'Trauma Surgery']],
  ['Radiology', ['Diagnostic Imaging', 'Interventional Radiology']],
  ['Emergency Medicine', ['Trauma', 'Critical Care']],
  ['Haematology', ['Sickle Cell Disease', 'Blood Disorders']],
  ['Infectious Diseases', ['HIV Medicine', 'Tropical Medicine']],
  ['Dentistry', ['Orthodontics', 'Oral Surgery']],
  ['Nutrition and Dietetics', ['Clinical Nutrition', 'Weight Management']],
  ['Physiotherapy', ['Sports Rehabilitation', 'Neurological Rehabilitation']],
  ['Public Health', ['Epidemiology', 'Community Health']],
  ['Anaesthesiology', ['Pain Management', 'Critical Care Anaesthesia']],
];
const DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const SCHEDULES = [
  { days: DAYS.slice(0, 5), start: '09:00', end: '17:00' },
  { days: DAYS.slice(0, 5), start: '08:00', end: '14:00' },
  { days: DAYS.slice(0, 6), start: '10:00', end: '18:00' },
  { days: ['monday', 'wednesday', 'friday'], start: '12:00', end: '20:00' },
  { days: ['tuesday', 'thursday', 'saturday'], start: '09:00', end: '15:00' },
  { days: DAYS, start: '07:00', end: '13:00' },
  { days: DAYS.slice(0, 5), start: '16:00', end: '22:00' },
];

// Deterministic pseudo-random so a re-run produces the same people.
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
const pick = (r, a) => a[Math.floor(r() * a.length)];

function buildDoctor(i) {
  const r = rng(1000 + i);
  const cc = r() < 0.72 ? 'NG' : 'GH';
  const gender = r() < 0.5 ? 'male' : 'female';
  const first = pick(r, NAMES[cc][gender]);
  const last = pick(r, NAMES[cc].last);
  const [specialty, subs] = SPECIALTIES[i % SPECIALTIES.length];
  const years = 2 + Math.floor(r() * 30);
  const gradYear = 2025 - years - 1;
  const city = pick(r, CITIES[cc]);
  const c = COUNTRY[cc];
  const n = String(i).padStart(4, '0');
  return {
    i, cc, gender, specialty, subspecialty: pick(r, subs), years, gradYear, city, c,
    fullName: `${first} ${last}`,
    email: `dr.${first}.${last}.${n}@${DOMAIN}`.toLowerCase(),
    phone: `${c.phone}${String(10000000 + i * 7919 % 89999999).slice(0, 8)}`,
    license: `${c.prefix}-STG-${n}`,
    university: pick(r, UNIVERSITIES[cc]),
    fee: pick(r, c.fees),
    schedule: SCHEDULES[i % SCHEDULES.length],
  };
}

// Every account gets its own photo, never reused. Assignments are saved, so later
// top-up runs (with more photos added) can never hand out a photo already in use.
const ASSIGN_FILE = process.env.SEED_ASSIGNMENTS || '/seed/photo-assignments.json';
const assigned = fs.existsSync(ASSIGN_FILE) ? JSON.parse(fs.readFileSync(ASSIGN_FILE, 'utf8')) : {};
const usedPhotos = new Set(Object.values(assigned));
function photoFor(email, gender) {
  if (assigned[email]) return path.join(PHOTOS, assigned[email]);
  const g = gender === 'male' ? 'men' : 'women';
  const free = fs.readdirSync(path.join(PHOTOS, g)).filter((f) => /^\d+\.jpg$/.test(f))
    .sort((a, b) => parseInt(a) - parseInt(b)).map((f) => `${g}/${f}`).find((rel) => !usedPhotos.has(rel));
  if (!free) return null; // none left this round
  assigned[email] = free; usedPhotos.add(free);
  fs.writeFileSync(ASSIGN_FILE, JSON.stringify(assigned, null, 1));
  return path.join(PHOTOS, free);
}

// --------------------------------------------------------------- HTTP helpers
const fakeIp = (i) => `10.${200 + (Math.floor(i / 65025) % 50)}.${Math.floor(i / 255) % 255}.${(i % 255) + 1}`;

async function call(method, url, { token, json, form, ip } = {}) {
  const headers = { 'X-Forwarded-For': ip || '10.250.0.1' };
  if (token) headers.Authorization = `Bearer ${token}`;
  let body;
  if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  if (form) body = form;
  const res = await fetch(API + url, { method, headers, body, redirect: 'manual' });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok && !(res.status >= 300 && res.status < 400)) {
    const err = new Error(`${method} ${url} -> ${res.status}: ${typeof data === 'string' ? data.slice(0, 300) : JSON.stringify(data).slice(0, 300)}`);
    err.status = res.status; err.data = data; throw err;
  }
  return data;
}
const tokenOf = (d) => d?.accessToken || d?.data?.accessToken || d?.tokens?.accessToken || d?.token;
const pdf = (title) => {
  // Minimal valid one-page PDF clearly marked as a sample.
  const text = `SAMPLE - STAGING TEST DOCUMENT - NOT A REAL ${title.toUpperCase()}`;
  const stream = `BT /F1 14 Tf 40 700 Td (${text}) Tj ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n'; const offs = [];
  objs.forEach((o, k) => { offs.push(out.length); out += `${k + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out);
};

// ------------------------------------------------------------- workflow steps
async function signupAndVerify(db, { email, fullName, role, phone, country, specialty }, ip) {
  const body = { fullName, email, password: PASSWORD, role, phoneNumber: phone };
  if (role === 'doctor') body.departmentSpecialty = specialty;
  if (country) body.country = country;
  try {
    await call('POST', '/api/auth/signup', { json: body, ip });
  } catch (e) {
    if (!/already/i.test(e.message)) throw e;
  }
  const { rows: [u] } = await db.query('SELECT id, status FROM users WHERE email = $1 AND role = $2', [email, role]);
  if (!u) throw new Error(`signup did not create ${email}`);
  if (u.status === 'pending_email_verification') {
    const { rows: [ev] } = await db.query(
      'SELECT token FROM email_verifications WHERE "userId" = $1 AND "usedAt" IS NULL ORDER BY "createdAt" DESC LIMIT 1', [u.id]);
    if (!ev) throw new Error(`no email verification link recorded for ${email}`);
    // The same link the verification email contains.
    await call('GET', `/api/auth/verify-email?token=${encodeURIComponent(ev.token)}`, { ip });
  }
  return u.id;
}

async function login(email, role, ip, password = PASSWORD) {
  const d = await call('POST', '/api/auth/login', { json: { email, password, role, deviceFingerprint: 'staging-seed' }, ip });
  const t = tokenOf(d);
  if (!t) throw new Error(`login for ${email} returned no access token`);
  return t;
}

async function seedDoctor(db, adminToken, d) {
  const ip = fakeIp(d.i + 1);
  const doctorId = await signupAndVerify(db, { email: d.email, fullName: d.fullName, role: 'doctor', phone: d.phone, specialty: d.specialty }, ip);
  const { rows: [state] } = await db.query('SELECT status FROM users WHERE id = $1', [doctorId]);
  let token = await login(d.email, 'doctor', ip);

  // 4. profile (skip if it already exists from an earlier run)
  const { rows: prof } = await db.query('SELECT id FROM doctor_profiles WHERE "userId" = $1', [doctorId]);
  if (!prof.length) {
    await call('POST', '/api/doctor/profile', {
      token, ip, json: {
        gender: d.gender,
        dateOfBirth: `${d.gradYear - 24}-0${1 + (d.i % 9)}-1${d.i % 9}`,
        nationality: d.c.name === 'Nigeria' ? 'Nigerian' : 'Ghanaian',
        contactNumber: d.phone,
        residentialAddress: `${d.city}, ${d.c.name}`,
        professionalLicense: {
          medicalLicenseNumber: d.license,
          countryOfLicense: d.c.name,
          licenseAuthority: d.c.authority,
          licenseExpiryDate: '2028-12-31',
          yearsOfExperience: d.years,
          areasOfSpecialization: [d.specialty, d.subspecialty],
          subspecialty: d.subspecialty,
          medicalInstitution: d.university,
        },
        professionalCertificate: [{
          institution: d.university,
          degree: 'MBBS',
          fieldOfStudy: 'Medicine and Surgery',
          startYear: d.gradYear - 6,
          endYear: d.gradYear,
          certificateName: 'Bachelor of Medicine, Bachelor of Surgery',
          issuingBody: d.university,
          issueDate: `${d.gradYear}-07-01`,
        }],
        clinicalPractice: {
          clinicName: `${d.city} ${d.specialty} Clinic`,
          location: `${d.city}, ${d.c.name}`,
          daysAvailableFrom: d.schedule.days[0],
          daysAvailableTo: d.schedule.days[d.schedule.days.length - 1],
          timeAvailableFrom: `${d.schedule.start}:00`,
          timeAvailableTo: `${d.schedule.end}:00`,
          consultationFee: d.fee,
        },
        digitalHealthTools: { consentToUseAITools: true, useARVR: false },
      },
    });
  }

  // 5. profile picture + specialty, uploaded as a real multipart file
  const { rows: [img] } = await db.query('SELECT "profileImageUrl" FROM users WHERE id = $1', [doctorId]);
  if (!img.profileImageUrl) {
    const form = new FormData();
    form.append('departmentSpecialty', d.specialty);
    form.append('file', new Blob([fs.readFileSync(d.photo)], { type: 'image/jpeg' }), 'profile.jpg');
    await call('PUT', '/api/doctor/auth-info', { token, ip, form });
  }

  // 6-8. verification (only while the doctor is still waiting for it)
  if (state.status !== 'doctor_active') {
    let { rows: [vr] } = await db.query(
      `SELECT id, status FROM verification_requests WHERE "doctorId" = $1 ORDER BY "createdAt" DESC LIMIT 1`, [doctorId]);
    if (!vr) {
      const sub = await call('POST', '/api/doctor/verification/submit', {
        token, ip, json: {
          licenseNumber: d.license, countryCode: d.cc, issuingAuthority: d.c.authority,
          licenseType: 'Full Registration', issueDate: `${d.gradYear + 1}-01-15`, expiryDate: '2028-12-31',
        },
      });
      vr = sub.verificationRequest;
    }
    const { rows: docs } = await db.query('SELECT "documentType" FROM verification_documents WHERE "verificationRequestId" = $1', [vr.id]);
    const need = [['medical_license', 'Medical Licence'], ['medical_degree', 'Medical Degree'], ['government_id', 'Government ID']]
      .filter(([t]) => !docs.some((x) => x.documentType === t));
    if (need.length) {
      const form = new FormData();
      need.forEach(([type, title], k) => {
        form.append(`documentType_${k}`, type);
        form.append(`documentName_${k}`, `${title} (sample)`);
        form.append('files', new Blob([pdf(title)], { type: 'application/pdf' }), `${type}.pdf`);
      });
      await call('POST', `/api/doctor/verification/${vr.id}/documents`, { token, ip, form });
    }
    await call('POST', `/api/admin/verification/${vr.id}/approve`, {
      token: adminToken, json: { notes: 'Staging seed: sample documents reviewed and approved.' },
    });
    token = await login(d.email, 'doctor', ip); // fresh token after activation
  }

  // 9. pricing + weekly availability (needs the subscription created at approval)
  const { rows: pr } = await db.query('SELECT 1 FROM doctor_pricing WHERE "doctorId" = $1 LIMIT 1', [doctorId]);
  if (!pr.length) {
    for (const [type, mult, dur] of [['consultation', 1, 30], ['follow-up', 0.6, 20]]) {
      await call('POST', `/api/doctor/${doctorId}/pricing`, {
        token, ip, json: { consultationType: type, price: Math.round(d.fee * mult), currency: d.c.currency, duration: dur },
      });
    }
  }
  const { rows: av } = await db.query('SELECT 1 FROM doctor_availability WHERE "doctorId" = $1 LIMIT 1', [doctorId]);
  if (!av.length) {
    await call('POST', `/api/doctor/${doctorId}/availability`, {
      token, ip, json: d.schedule.days.map((day) => ({
        dayOfWeek: day, startTime: d.schedule.start, endTime: d.schedule.end,
        slotDuration: 30, breakTime: 0, minimumNoticeMinutes: 60, timezone: d.c.tz, isAvailable: true,
      })),
    });
  }
  return doctorId;
}

async function seedPatient(db, p) {
  const ip = fakeIp(900000);
  const id = await signupAndVerify(db, { email: p.email, fullName: p.fullName, role: 'patient', phone: p.phone, country: 'Nigeria' }, ip);
  const token = await login(p.email, 'patient', ip);
  const { rows: [img] } = await db.query('SELECT "profileImageUrl" FROM users WHERE id = $1', [id]);
  if (!img.profileImageUrl) {
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(p.photo)], { type: 'image/jpeg' }), 'profile.jpg');
    await call('PUT', '/api/patient/auth-info', { token, ip, form }).catch((e) => console.log(`  patient photo: ${e.message}`));
  }
  return id;
}

// ------------------------------------------------------------------------ main
(async () => {
  const db = new Client({ host: process.env.DB_HOST, port: +process.env.DB_PORT, database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASS });
  await db.connect();
  // The staging admin who reviews and approves the doctors (created once, no MFA, staging only).
  const { rows: admins } = await db.query("SELECT id FROM users WHERE email = $1 AND role = 'admin'", [ADMIN_EMAIL]);
  if (!admins.length) {
    const hash = await require('bcryptjs').hash(ADMIN_PASSWORD, 12);
    await db.query(
      `INSERT INTO users ("fullName", email, "passwordHash", role, status, tier, provider, "mfaEnabled", "isOnline", "totalReferrals", "averageRating", "totalRatings", "mustChangePassword")
       VALUES ('Staging Verification Admin', $1, $2, 'admin', 'active', 'free', 'local', false, false, 0, 0, 0, false)`, [ADMIN_EMAIL, hash]);
    console.log('Created staging admin', ADMIN_EMAIL);
  }
  const adminToken = await login(ADMIN_EMAIL, 'admin', '10.250.0.2', ADMIN_PASSWORD);

  const results = { ok: 0, failed: [] };
  const run = async (label, fn) => {
    try { const id = await fn(); results.ok++; return id; } catch (e) { results.failed.push(`${label}: ${e.message}`); console.log(`FAIL ${label}: ${e.message}`); return null; }
  };

  if (ONLY !== 'bulk') {
    const testDoctor = { ...buildDoctor(99999), fullName: 'Test Doctor', email: `test.doctor@${DOMAIN}`, specialty: 'General Practice', subspecialty: 'Family Medicine', cc: 'NG', c: COUNTRY.NG, license: 'MDCN-STG-TEST', gender: 'female' };
    testDoctor.photo = photoFor(testDoctor.email, 'female');
    console.log('Test doctor:', await run('test doctor', () => seedDoctor(db, adminToken, testDoctor)) ? 'ready' : 'FAILED');
    console.log('Test patient:', await run('test patient', () => seedPatient(db, { email: `test.patient@${DOMAIN}`, fullName: 'Test Patient', phone: '+99980999990001', photo: photoFor(`test.patient@${DOMAIN}`, 'male') })) ? 'ready' : 'FAILED');
  }

  let waiting = 0;
  if (ONLY !== 'test-accounts') {
    for (let i = START; i < COUNT; i++) {
      const d = buildDoctor(i);
      d.photo = photoFor(d.email, d.gender);
      if (!d.photo) { waiting++; continue; } // waits for the next batch of photos
      await run(`doctor ${i} ${d.email}`, () => seedDoctor(db, adminToken, d));
      if ((i + 1) % 25 === 0) console.log(`progress ${i + 1}/${COUNT} ok=${results.ok} failed=${results.failed.length}`);
    }
  }

  const { rows: [sum] } = await db.query(
    `SELECT count(*) FILTER (WHERE role='doctor' AND status='doctor_active' AND email LIKE '%@${DOMAIN}') AS active_doctors,
            count(*) FILTER (WHERE role='doctor' AND email LIKE '%@${DOMAIN}' AND "profileImageUrl" IS NOT NULL) AS with_photo
       FROM users`);
  console.log(`SUMMARY waiting_for_photo=${waiting} ok=${results.ok} failed=${results.failed.length} active_doctors=${sum.active_doctors} with_photo=${sum.with_photo}`);
  await db.end();
  process.exit(results.failed.length ? 1 : 0);
})().catch((e) => { console.error('SEED ABORTED:', e.message); process.exit(1); });
