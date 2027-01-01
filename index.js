const express = require('express');
const path = require('path');
const crypto = require('crypto');
require('dotenv').config();
const session = require('express-session');
const passport = require('passport');
const GoogleStrategy = require('passport-google-oauth20').Strategy;
const { neon } = require('@neondatabase/serverless');

const app = express();
const PORT = process.env.PORT || 3000;
const faceMatchCache = new Map();
const liveGoogleTokens = new Map();
const workspaceCache = new Map();

const APP_TIME_ZONE = process.env.APP_TIME_ZONE || 'Asia/Karachi';
function getAppDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: APP_TIME_ZONE }).format(date);
}

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ extended: false, limit: '16kb' }));

const requiredEnv = ['SESSION_SECRET', 'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'DATABASE_URL'];
const missingEnv = requiredEnv.filter((key) => !process.env[key]);
if (missingEnv.length) {
  console.error(`Missing environment variables: ${missingEnv.join(', ')}. Copy .env.example to .env and fill it in.`);
  process.exit(1);
}

const sql = neon(process.env.DATABASE_URL);
class NeonSessionStore extends session.Store {
  async get(sid, callback) {
    try {
      const rows = await sql`SELECT sess FROM app_sessions WHERE sid = ${sid} AND expire > NOW() LIMIT 1`;
      callback(null, rows[0]?.sess || null);
    } catch (error) { callback(error); }
  }
  async set(sid, sess, callback = () => { }) {
    try {
      const expires = sess.cookie?.expires ? new Date(sess.cookie.expires) : new Date(Date.now() + 7 * 86400000);
      await sql`INSERT INTO app_sessions (sid, sess, expire) VALUES (${sid}, ${JSON.stringify(sess)}, ${expires}) ON CONFLICT (sid) DO UPDATE SET sess = EXCLUDED.sess, expire = EXCLUDED.expire`;
      callback(null);
    } catch (error) { callback(error); }
  }
  async destroy(sid, callback = () => { }) {
    try { await sql`DELETE FROM app_sessions WHERE sid = ${sid}`; callback(null); }
    catch (error) { callback(error); }
  }
  async touch(sid, sess, callback = () => { }) { this.set(sid, sess, callback); }
}
app.use(session({
  secret: process.env.SESSION_SECRET,
  store: new NeonSessionStore(),
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 7 * 24 * 60 * 60 * 1000 },
}));
app.use(passport.initialize());
app.use(passport.session());

app.use((req, res, next) => {
  res.locals.currentPath = req.path;
  next();
});

passport.use(new GoogleStrategy({
  clientID: process.env.GOOGLE_CLIENT_ID,
  clientSecret: process.env.GOOGLE_CLIENT_SECRET,
  callbackURL: process.env.GOOGLE_CALLBACK_URL || 'http://localhost:3000/auth/google/callback',
}, async (accessToken, refreshToken, profile, done) => {
  try {
    const email = profile.emails?.[0]?.value?.toLowerCase();
    if (!email) return done(null, false, { message: 'Google did not provide an email address.' });

    const rows = await sql`
      INSERT INTO users (google_id, email, full_name, avatar_url)
      VALUES (${profile.id}, ${email}, ${profile.displayName || email}, ${profile.photos?.[0]?.value || null})
      ON CONFLICT (google_id) DO UPDATE SET
        email = EXCLUDED.email,
        full_name = EXCLUDED.full_name,
        avatar_url = EXCLUDED.avatar_url,
        updated_at = NOW()
      RETURNING id, google_id, email, full_name, avatar_url
    `;
    return done(null, { ...rows[0], googleAccessToken: accessToken, googleRefreshToken: refreshToken });
  } catch (error) {
    return done(error);
  }
}));

passport.serializeUser((user, done) => done(null, { id: user.id, accessToken: user.googleAccessToken, refreshToken: user.googleRefreshToken }));
passport.deserializeUser(async (sessionUser, done) => {
  try {
    const rows = await sql`SELECT id, google_id, email, full_name, avatar_url FROM users WHERE id = ${sessionUser.id} LIMIT 1`;
    done(null, rows[0] ? { ...rows[0], googleAccessToken: sessionUser.accessToken, googleRefreshToken: sessionUser.refreshToken } : false);
  } catch (error) { done(error); }
});

async function getLiveGoogleToken(req) {
  const cached = liveGoogleTokens.get(String(req.user.id));
  if (cached && cached.expiresAt > Date.now()) return cached.accessToken;
  const refreshToken = req.user?.googleRefreshToken;
  if (!refreshToken) throw new Error('Google Drive authorization expired. Sign out, then sign in again and approve Drive access.');
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID, client_secret: process.env.GOOGLE_CLIENT_SECRET, refresh_token: refreshToken, grant_type: 'refresh_token' }),
  });
  const data = await response.json();
  if (!response.ok || !data.access_token) throw new Error(`Google authorization refresh failed: ${data.error_description || data.error || 'Sign in again and approve Drive access.'}`);
  req.user.googleAccessToken = data.access_token;
  liveGoogleTokens.set(String(req.user.id), { accessToken: data.access_token, expiresAt: Date.now() + 50 * 60 * 1000 });
  if (req.session?.passport?.user) req.session.passport.user.accessToken = data.access_token;
  await new Promise((resolve, reject) => req.session.save((error) => error ? reject(error) : resolve()));
  return data.access_token;
}

async function getWorkspaceData(req, force = false) {
  const key = String(req.user.id);
  const cached = workspaceCache.get(key);
  if (!force && cached && Date.now() - cached.time < 20000) return cached.data;
  if (!force && cached?.pending) return cached.pending;
  const pending = (async () => {
    const token = await getLiveGoogleToken(req);
    const headers = { Authorization: `Bearer ${token}` };
    const drive = async (url) => {
      const response = await fetch(url, { headers });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error?.message || `Google Drive request failed (${response.status}).`);
      return data;
    };
    const folderData = await drive(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent("name='Attendly Data' and mimeType='application/vnd.google-apps.folder' and trashed=false")}&fields=files(id)`);
    const folderId = folderData.files?.[0]?.id || null;
    let employeesSheetId = null, attendanceSheetId = null, employees = [], attendanceEvents = [];
    if (folderId) {
      const files = await drive(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`'${folderId}' in parents and trashed=false`)}&fields=files(id,name,mimeType)`);
      employeesSheetId = files.files?.find((f) => f.name === 'Employees' && f.mimeType === 'application/vnd.google-apps.spreadsheet')?.id || null;
      attendanceSheetId = files.files?.find((f) => f.name === 'Attendance' && f.mimeType === 'application/vnd.google-apps.spreadsheet')?.id || null;
      const [employeeValues, attendanceValues] = await Promise.all([
        employeesSheetId ? drive(`https://sheets.googleapis.com/v4/spreadsheets/${employeesSheetId}/values/Employees!A2:F`) : Promise.resolve({ values: [] }),
        attendanceSheetId ? drive(`https://sheets.googleapis.com/v4/spreadsheets/${attendanceSheetId}/values/Attendance!A2:E`) : Promise.resolve({ values: [] }),
      ]);
      employees = (employeeValues.values || []).map(([id, name, email, department, imageId, descriptor]) => ({ id, name, email, department, imageUrl: imageId, descriptor }));
      attendanceEvents = attendanceValues.values || [];
    }
    const data = { folderId, employeesSheetId, attendanceSheetId, employees, attendanceEvents };
    workspaceCache.set(key, { time: Date.now(), data });
    return data;
  })();
  workspaceCache.set(key, { pending, time: 0 });
  try { return await pending; } catch (error) { workspaceCache.delete(key); throw error; }
}

app.get('/login', (req, res) => req.isAuthenticated() ? res.redirect('/') : res.render('login'));
app.get('/auth/google', passport.authenticate('google', { scope: ['profile', 'email', 'https://www.googleapis.com/auth/drive.file'], accessType: 'offline', prompt: 'consent' }));
app.get('/auth/google/callback', passport.authenticate('google', { failureRedirect: '/login' }), (_req, res) => res.redirect('/'));
app.post('/logout', (req, res, next) => req.logout((error) => error ? next(error) : req.session.destroy(() => res.redirect('/login'))));
function buildDashboardData(employees, attendanceEvents) {
  const today = getAppDate();
  const todayEvents = attendanceEvents.filter((row) => row[0] === today);
  const latestByEmployee = new Map();
  for (const row of attendanceEvents) {
    if (row[1]) latestByEmployee.set(row[1], row);
  }
  const checkedInToday = [...latestByEmployee.values()].filter((row) => row[0] === today && String(row[3] || '').trim().toLowerCase() === 'sign in').length;
  const weekly = Array.from({ length: 7 }, (_, index) => {
    const day = new Date(Date.now() - (6 - index) * 86400000);
    const date = getAppDate(day);
    return {
      date,
      label: day.toLocaleDateString('en', { weekday: 'short', timeZone: APP_TIME_ZONE }),
      count: attendanceEvents.filter((row) => row[0] === date && String(row[3] || '').trim().toLowerCase() === 'sign in').length,
    };
  });
  const recentActivity = [...attendanceEvents]
    .filter((row) => row[4])
    .sort((a, b) => new Date(b[4]).getTime() - new Date(a[4]).getTime())
    .slice(0, 8)
    .map(([date, employeeId, name, status, matchedAt]) => ({ date, employeeId, name, status, matchedAt }));
  return {
    employeeCount: employees.length,
    faceEnrolled: employees.filter((employee) => employee.descriptor).length,
    checkedInToday,
    todayEvents: todayEvents.length,
    weekly,
    recentActivity,
    today,
  };
}

app.get('/', (req, res) => {
  if (!req.isAuthenticated()) return res.redirect('/login');
  res.render('dashboard', { user: req.user });
});

app.get('/api/dashboard-data', async (req, res) => {
  if (!req.isAuthenticated()) return res.status(401).json({ error: 'Your session has expired. Please sign in again.' });
  try {
    const { employees, attendanceEvents } = await getWorkspaceData(req);
    res.set('Cache-Control', 'private, no-store');
    res.json({ data: buildDashboardData(employees, attendanceEvents) });
  } catch (error) {
    res.status(500).json({ error: error.message || 'Could not load dashboard data.' });
  }
});
app.get('/employees', async (req, res, next) => {
  if (!req.isAuthenticated()) return res.redirect('/login');
  try {
    const { employees } = await getWorkspaceData(req);
    res.render('employees', { user: req.user, employees });
  } catch (error) { next(error); }
});
app.get('/employees/new', (req, res) => req.isAuthenticated()
  ? res.render('employee-new', { user: req.user })
  : res.redirect('/login'));

app.get('/api/drive-image/:fileId', async (req, res) => {
  if (!req.isAuthenticated()) return res.sendStatus(401);
  try {
    const response = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(req.params.fileId)}?alt=media`, { headers: { Authorization: `Bearer ${await getLiveGoogleToken(req)}` } });
    if (!response.ok) return res.sendStatus(response.status);
    res.setHeader('Content-Type', response.headers.get('content-type') || 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(Buffer.from(await response.arrayBuffer()));
  } catch (error) { res.status(502).send('Could not load employee face image.'); }
});

app.get('/attendance/scan', (req, res) => req.isAuthenticated() ? res.render('attendance-scan', { user: req.user }) : res.redirect('/login'));
app.get('/profile', (req, res) => req.isAuthenticated() ? res.render('profile', { user: req.user }) : res.redirect('/login'));
app.get('/attendance', async (req, res, next) => {
  if (!req.isAuthenticated()) return res.redirect('/login');
  try {
    const { attendanceEvents } = await getWorkspaceData(req);
    let attendance = [];
        const grouped = new Map();
        for (const [date, employeeId, name, status, matchedAt] of attendanceEvents) {
          if (!date || !employeeId || !matchedAt) continue;
          const key = `${date}|${employeeId}`;
          if (!grouped.has(key)) grouped.set(key, { date, employeeId, name, sessions: [], totalMs: 0 });
          const item = grouped.get(key);
          const time = new Date(matchedAt).getTime();
          const normalizedStatus = String(status || '').trim().toLowerCase();
          if (['sign in', 'in', 'check in', 'checked in'].includes(normalizedStatus)) item.sessions.push({ in: matchedAt, out: null });
          else if (['sign out', 'out', 'check out', 'checked out'].includes(normalizedStatus) && item.sessions.length && !item.sessions[item.sessions.length - 1].out) {
            const current = item.sessions[item.sessions.length - 1]; current.out = matchedAt;
            item.totalMs += Math.max(0, time - new Date(current.in).getTime());
          }
        }
        attendance = [...grouped.values()].map((item) => ({ ...item, sessionCount: item.sessions.length, firstIn: item.sessions[0]?.in || null, lastOut: item.sessions[item.sessions.length - 1]?.out || null, totalHours: (item.totalMs / 3600000).toFixed(2) })).reverse();
    res.render('attendance', { user: req.user, attendance });
  } catch (error) { next(error); }
});

app.post('/api/attendance/mark', async (req, res) => {
  if (!req.isAuthenticated()) return res.status(401).json({ error: 'Please sign in again.' });
  const { employeeId } = req.body || {};
  if (!employeeId) return res.status(400).json({ error: 'Matched employee ID is required.' });
  try {
    const token = await getLiveGoogleToken(req);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const foldersRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent("name='Attendly Data' and mimeType='application/vnd.google-apps.folder' and trashed=false")}&fields=files(id)`, { headers });
    const folderId = (await foldersRes.json()).files?.[0]?.id;
    if (!folderId) throw new Error('Attendly Drive folder not found.');
    const filesRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`name='Attendance' and '${folderId}' in parents and trashed=false`)}&fields=files(id)`, { headers });
    const files = await filesRes.json();
    let sheetId = files.files?.[0]?.id;
    if (!sheetId) {
      const createRes = await fetch('https://sheets.googleapis.com/v4/spreadsheets', { method: 'POST', headers, body: JSON.stringify({ properties: { title: 'Attendance' }, sheets: [{ properties: { title: 'Attendance' } }] }) });
      const created = await createRes.json(); if (!createRes.ok) throw new Error(created.error?.message || 'Could not create Attendance sheet.');
      sheetId = created.spreadsheetId;
      await fetch(`https://www.googleapis.com/drive/v3/files/${sheetId}?addParents=${folderId}&fields=id,parents`, { method: 'PATCH', headers });
      await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Attendance!A1:E1?valueInputOption=RAW`, { method: 'PUT', headers, body: JSON.stringify({ values: [['Date', 'Employee ID', 'Employee name', 'Status', 'Matched at']] }) });
    }
    const today = getAppDate();
    const rowsRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Attendance!A2:E`, { headers });
    const rows = (await rowsRes.json()).values || [];
    const previous = rows.filter((r) => r[0] === today && r[1] === employeeId).at(-1);
    const event = previous?.[3] === 'Sign in' ? 'Sign out' : 'Sign in';
    const empFilesRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`name='Employees' and '${folderId}' in parents and trashed=false`)}&fields=files(id)`, { headers });
    const empSheetId = (await empFilesRes.json()).files?.[0]?.id;
    const employeeRows = empSheetId ? (await (await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${empSheetId}/values/Employees!A2:D`, { headers })).json()).values || [] : [];
    const emp = employeeRows.find((r) => r[0] === employeeId);
    if (!emp) return res.status(404).json({ error: 'Matched employee is no longer in the employee sheet.' });
    const now = new Date(); const matchedAt = now.toISOString();
    const append = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Attendance!A:E:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, { method: 'POST', headers, body: JSON.stringify({ values: [[today, employeeId, emp[1], event, matchedAt]] }) });
    const appendResult = await append.json(); if (!append.ok) throw new Error(appendResult.error?.message || 'Could not save attendance.');
    res.json({ success: true, employeeId, name: emp[1], date: today, event, matchedAt });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.delete('/api/employees/:employeeId', async (req, res) => {
  if (!req.isAuthenticated()) return res.status(401).json({ error: 'Please sign in again.' });
  try {
    const token = await getLiveGoogleToken(req);
    const auth = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const listResponse = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent("name='Attendly Data' and mimeType='application/vnd.google-apps.folder' and trashed=false")}&fields=files(id)`, { headers: auth });
    const folders = await listResponse.json();
    const folderId = folders.files?.[0]?.id;
    if (!folderId) return res.status(404).json({ error: 'Attendly Drive folder not found.' });
    const sheetResponse = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`name='Employees' and '${folderId}' in parents and trashed=false`)}&fields=files(id)`, { headers: auth });
    const sheets = await sheetResponse.json();
    const sheetId = sheets.files?.[0]?.id;
    if (!sheetId) return res.status(404).json({ error: 'Employees sheet not found.' });
    const rowsResponse = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Employees!A2:F`, { headers: auth });
    const rowsData = await rowsResponse.json();
    const rowIndex = (rowsData.values || []).findIndex((row) => row[0] === req.params.employeeId);
    if (rowIndex < 0) return res.status(404).json({ error: 'Employee not found.' });
    const imageId = rowsData.values[rowIndex][4];
    const metaResponse = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}?fields=sheets.properties`, { headers: auth });
    const meta = await metaResponse.json();
    const tabId = meta.sheets?.find((sheet) => sheet.properties.title === 'Employees')?.properties.sheetId;
    if (tabId === undefined) return res.status(500).json({ error: 'Employees sheet tab not found.' });
    const deleteResponse = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}:batchUpdate`, { method: 'POST', headers: auth, body: JSON.stringify({ requests: [{ deleteDimension: { range: { sheetId: tabId, dimension: 'ROWS', startIndex: rowIndex + 1, endIndex: rowIndex + 2 } } }] }) });
    const deleteResult = await deleteResponse.json();
    if (!deleteResponse.ok) return res.status(500).json({ error: deleteResult.error?.message || 'Could not delete sheet row.' });
    if (imageId) await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(imageId)}`, { method: 'DELETE', headers: auth });
    res.json({ success: true });
  } catch (error) { res.status(500).json({ error: error.message }); }
});

app.put('/api/employees/:employeeId', async (req, res) => {
  if (!req.isAuthenticated()) return res.status(401).json({ error: 'Please sign in again.' });
  const { name, email, department, faceImage, faceDescriptor, faceDescriptors } = req.body;
  if (!name || !email || !department) return res.status(400).json({ error: 'Name, email, and department are required.' });
  try {
    const token = await getLiveGoogleToken(req);
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };

    const foldersRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent("name='Attendly Data' and mimeType='application/vnd.google-apps.folder' and trashed=false")}&fields=files(id)`, { headers });
    const folders = await foldersRes.json();
    const folderId = folders.files?.[0]?.id;
    if (!folderId) return res.status(404).json({ error: 'Attendly Drive folder not found.' });

    const sheetsRes = await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`name='Employees' and '${folderId}' in parents and trashed=false`)}&fields=files(id)`, { headers });
    const sheets = await sheetsRes.json();
    const sheetId = sheets.files?.[0]?.id;
    if (!sheetId) return res.status(404).json({ error: 'Employees sheet not found.' });

    const valuesRes = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Employees!A2:F`, { headers });
    const values = await valuesRes.json();
    const row = (values.values || []).findIndex((v) => v[0] === req.params.employeeId);
    if (row < 0) return res.status(404).json({ error: 'Employee not found.' });

    let imageId = values.values[row][4];
    let descriptor = values.values[row][5] || '';

    // If new face supplied → upload new image, delete old one
    if (faceImage?.startsWith('data:image/jpeg;base64,')) {
      const imageBytes = Buffer.from(faceImage.split(',')[1], 'base64');
      const boundary = `attendly_${Date.now()}`;
      const metadata = JSON.stringify({ name: `employee-${Date.now()}.jpg`, parents: [folderId] });
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`),
        imageBytes,
        Buffer.from(`\r\n--${boundary}--`),
      ]);
      const uploadRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
        body,
      });
      const uploaded = await uploadRes.json();
      if (!uploadRes.ok) throw new Error(uploaded.error?.message || 'Could not upload new face image.');
      const oldImageId = imageId;
      imageId = uploaded.id;
      if (oldImageId) {
        await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(oldImageId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
      }
      const samples = Array.isArray(faceDescriptors) ? faceDescriptors : (Array.isArray(faceDescriptor) ? [faceDescriptor] : []);
      const validSamples = samples.filter((sample) => Array.isArray(sample) && sample.length === 128 && sample.every(Number.isFinite));
      if (validSamples.length) descriptor = JSON.stringify(validSamples);
    }

    const update = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Employees!B${row + 2}:F${row + 2}?valueInputOption=USER_ENTERED`,
      { method: 'PUT', headers, body: JSON.stringify({ values: [[name, email, department, imageId, descriptor]] }) }
    );
    const result = await update.json();
    if (!update.ok) return res.status(500).json({ error: result.error?.message || 'Could not update employee.' });

    faceMatchCache.delete(String(req.user.id)); workspaceCache.delete(String(req.user.id));
    res.json({ success: true, employeeId: req.params.employeeId, name, email, department, imageUrl: imageId ? `/api/drive-image/${imageId}` : null, faceEnrolled: Boolean(descriptor) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/employees', async (req, res) => {
  if (!req.isAuthenticated()) return res.status(401).json({ error: 'Please sign in again.' });
  const { name, email, department, faceImage, faceDescriptor, faceDescriptors } = req.body;
  const incomingSamples = Array.isArray(faceDescriptors) ? faceDescriptors : (Array.isArray(faceDescriptor) ? [faceDescriptor] : []);
  const validFaceSamples = incomingSamples.filter((sample) => Array.isArray(sample) && sample.length === 128 && sample.every(Number.isFinite));
  if (!name || !email || !department || !faceImage?.startsWith('data:image/jpeg;base64,') || !validFaceSamples.length) {
    return res.status(400).json({ error: 'Name, email, department, and a valid completed face enrollment are required.' });
  }
  try {
    const token = await getLiveGoogleToken(req);
    const drive = async (url, options = {}) => {
      const response = await fetch(url, { ...options, headers: { Authorization: `Bearer ${token}`, ...(options.headers || {}) } });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error?.message || 'Google Drive request failed.');
      return data;
    };
    const query = encodeURIComponent("name='Attendly Data' and mimeType='application/vnd.google-apps.folder' and trashed=false");
    const folders = await drive(`https://www.googleapis.com/drive/v3/files?q=${query}&fields=files(id,name)`);
    const folderId = folders.files[0]?.id || (await drive('https://www.googleapis.com/drive/v3/files?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Attendly Data', mimeType: 'application/vnd.google-apps.folder' }) })).id;
    const sheetQuery = encodeURIComponent(`name='Employees' and '${folderId}' in parents and trashed=false`);
    const sheets = await drive(`https://www.googleapis.com/drive/v3/files?q=${sheetQuery}&fields=files(id,name)`);
    let sheetId = sheets.files[0]?.id;
    if (!sheetId) {
      const created = await fetch('https://sheets.googleapis.com/v4/spreadsheets', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ properties: { title: 'Employees' }, sheets: [{ properties: { title: 'Employees' } }] }) });
      const sheet = await created.json();
      if (!created.ok) throw new Error(sheet.error?.message || 'Could not create employee sheet.');
      sheetId = sheet.spreadsheetId;
      await drive(`https://www.googleapis.com/drive/v3/files/${sheetId}?addParents=${folderId}&fields=id,parents`, { method: 'PATCH' });
      await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Employees!A1:F1?valueInputOption=RAW`, { method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ values: [['Employee ID', 'Name', 'Email', 'Department', 'Face image ID', 'Face descriptor']] }) });
    }
    const imageBytes = Buffer.from(faceImage.split(',')[1], 'base64');
    const boundary = `attendly_${Date.now()}`;
    const metadata = JSON.stringify({ name: `employee-${Date.now()}.jpg`, parents: [folderId] });
    const body = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`), imageBytes, Buffer.from(`\r\n--${boundary}--`)]);
    const image = await drive('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink', { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body });
    const employeeId = `EMP-${Date.now().toString().slice(-6)}`;
    const append = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Employees!A:F:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ values: [[employeeId, name, email, department, image.id, JSON.stringify(validFaceSamples)]] }) });
    const result = await append.json();
    if (!append.ok) throw new Error(result.error?.message || 'Could not add employee to the sheet.');
    faceMatchCache.delete(String(req.user.id)); workspaceCache.delete(String(req.user.id));
    res.json({ employeeId, name, email, department, imageUrl: `/api/drive-image/${image.id}`, faceEnrolled: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Face matching utility — compares a live descriptor against all enrolled employees
app.post('/api/attendance/match', async (req, res) => {
  if (!req.isAuthenticated()) return res.status(401).json({ error: 'Please sign in again.' });
  const { descriptor } = req.body || {};
  const threshold = 0.6;
  if (!Array.isArray(descriptor) || descriptor.length !== 128 || !descriptor.every(Number.isFinite)) {
    return res.status(400).json({ error: 'A valid 128-value face descriptor is required.' });
  }
  try {
    const token = await getLiveGoogleToken(req);
    const cached = faceMatchCache.get(String(req.user.id));
    let employees;
    if (cached && Date.now() - cached.time < 30000) employees = cached.employees;
    else {
      const headers = { Authorization: `Bearer ${token}` };
      const folders = await (await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent("name='Attendly Data' and mimeType='application/vnd.google-apps.folder' and trashed=false")}&fields=files(id)`, { headers })).json();
      const folderId = folders.files?.[0]?.id;
      if (!folderId) return res.json({ match: null, reason: 'No employee data found.' });
      const sheets = await (await fetch(`https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`name='Employees' and '${folderId}' in parents and trashed=false`)}&fields=files(id)`, { headers })).json();
      const sheetId = sheets.files?.[0]?.id;
      if (!sheetId) return res.json({ match: null, reason: 'Employees sheet not found.' });
      const values = await (await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values/Employees!A2:F`, { headers })).json();
      if (values.error) throw new Error(values.error.message);
      employees = (values.values || []).map(([employeeId, name, email, department, imageId, descriptorJson]) => {
        let d = null; try { d = JSON.parse(descriptorJson); } catch (_) { }
        const descriptors = Array.isArray(d?.[0]) ? d : (Array.isArray(d) ? [d] : []);
        return { employeeId, name, email, department, imageId, descriptors };
      }).filter((e) => e.descriptors.length && e.descriptors.every((sample) => Array.isArray(sample) && sample.length === 128 && sample.every(Number.isFinite)));
      faceMatchCache.set(String(req.user.id), { employees, time: Date.now() });
    }

    if (!employees.length) return res.json({ match: null, reason: 'No enrolled face descriptors.' });

    // Euclidean distance
    let best = null, bestDist = Infinity;
    for (const emp of employees) {
      for (const sample of emp.descriptors) {
        let sum = 0;
        for (let i = 0; i < 128; i++) {
          const diff = descriptor[i] - sample[i];
          sum += diff * diff;
        }
        const dist = Math.sqrt(sum);
        if (dist < bestDist) { bestDist = dist; best = emp; }
      }
    }

    const t = Number(threshold);
    if (!best || bestDist > t) {
      return res.json({ match: null, distance: bestDist, threshold: t, reason: 'Low confidence — no match.' });
    }

    const confidence = Math.max(0, Math.min(1, 1 - bestDist / t));
    res.json({
      match: {
        employeeId: best.employeeId,
        name: best.name,
        email: best.email,
        department: best.department,
      },
      distance: Number(bestDist.toFixed(4)),
      confidence: Number(confidence.toFixed(3)),
      threshold: t,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});


const adminLoginAttempts = new Map();
function safeSecretEqual(input, expected) {
  const a = Buffer.from(String(input || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function requireAdmin(req, res, next) {
  if (req.session?.adminAuthenticated === true) return next();
  return res.redirect('/admin/login');
}
app.get('/admin/login', (req, res) => {
  if (!process.env.ADMIN_PASSWORD) return res.status(503).render('admin-login', { setupRequired: true, error: null });
  if (req.session?.adminAuthenticated) return res.redirect('/admin');
  res.render('admin-login', { setupRequired: false, error: null });
});
app.post('/admin/login', async (req, res, next) => {
  if (!process.env.ADMIN_PASSWORD) return res.status(503).render('admin-login', { setupRequired: true, error: null });
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const attempt = adminLoginAttempts.get(ip) || { count: 0, until: 0 };
  if (attempt.until > Date.now()) return res.status(429).render('admin-login', { setupRequired: false, error: 'Too many attempts. Try again in 15 minutes.' });
  if (!safeSecretEqual(req.body?.password, process.env.ADMIN_PASSWORD)) {
    attempt.count += 1;
    if (attempt.count >= 5) { attempt.count = 0; attempt.until = Date.now() + 15 * 60 * 1000; }
    adminLoginAttempts.set(ip, attempt);
    return res.status(401).render('admin-login', { setupRequired: false, error: 'Incorrect password. Please try again.' });
  }
  adminLoginAttempts.delete(ip);
  req.session.adminAuthenticated = true;
  req.session.adminLoginAt = Date.now();
  await new Promise((resolve, reject) => req.session.save(error => error ? reject(error) : resolve()));
  res.redirect('/admin');
});
app.post('/admin/logout', (req, res) => {
  if (req.session) {
    delete req.session.adminAuthenticated;
    delete req.session.adminLoginAt;
  }
  res.redirect('/admin/login');
});
app.get('/admin', requireAdmin, async (_req, res) => {
  try {
    const [countRows, accountRows] = await Promise.all([
      sql`SELECT COUNT(*)::int AS total FROM users`,
      sql`SELECT id, email, full_name, avatar_url, updated_at FROM users ORDER BY updated_at DESC NULLS LAST LIMIT 10`
    ]);
    const [activeRows] = await Promise.all([
      sql`SELECT COUNT(*)::int AS total FROM users WHERE updated_at >= NOW() - INTERVAL '30 days'`
    ]);
    res.set('Cache-Control', 'no-store');
    res.render('admin-dashboard', {
      stats: { totalAccounts: countRows[0]?.total || 0, recentlyUpdated: activeRows[0]?.total || 0 },
      accounts: accountRows,
      adminLoginAt: _req.session.adminLoginAt || Date.now()
    });
  } catch (error) {
    console.error('Admin dashboard query failed:', error);
    res.status(500).send('Admin dashboard is temporarily unavailable.');
  }
});

app.listen(PORT, () => {
  console.log(`Attendly dashboard running at http://localhost:${PORT}`);
});
