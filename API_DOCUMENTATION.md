# CareConnect BN - API Documentation

**Base URL**: `http://localhost:3000/api/v1`

## 1. Authentication
Base Path: `/auth`

### 1.1 Login
**POST** `/auth/login`
**Description**: Authenticate a user and receive access/refresh tokens.
**Request Body**:
```json
{
  "email": "user@example.com",
  "password": "Password123!"
}
```
**Response (200 OK)**:
```json
{
  "user": {
    "userId": "uuid-string",
    "email": "user@example.com",
    "firstName": "John",
    "lastName": "Doe",
    "role": "patient"
  },
  "tokens": {
    "accessToken": "jwt-token-string",
    "refreshToken": "jwt-token-string"
  }
}
```

### 1.2 Register
**POST** `/auth/register`
**Request Body**:
```json
{
  "email": "newuser@example.com",
  "password": "Password123!",
  "firstName": "Jane",
  "lastName": "Doe",
  "role": "patient", // "patient" or "doctor"
  "phoneNumber": "+250780000000"
}
```
**Response (201 Created)**: (Same structure as Login response)

### 1.3 Refresh Token
**POST** `/auth/refresh-token`
**Request Body**:
```json
{
  "refreshToken": "jwt-token-string"
}
```
**Response (200 OK)**:
```json
{
  "accessToken": "new-jwt-token-string",
  "refreshToken": "new-jwt-token-string"
}
```
Refresh tokens are single-use: store the new `refreshToken` from every response. Sending an
already-used refresh token again is treated as theft and ends the whole session (`401`).

### 1.4 Sessions
Every sign-in creates a server-side session. A token stops working (`401`) as soon as its session ends:
- `POST /auth/logout` ends the current session.
- Changing the password ends all other sessions; a password reset ends all of them.
- Suspending, deactivating or deleting an account ends all of its sessions.

After 5 wrong passwords in a row an account is locked for 15 minutes (demo accounts excepted).
A password-reset link works once, and only until the password changes.

## 2. Patients
Base Path: `/patient` (Headers: `Authorization: Bearer <token>`)

### 2.1 Get Profile
**GET** `/patient/profile`
**Response (200 OK)**:
```json
{
  "patientId": "uuid",
  "userId": "uuid",
  "dateOfBirth": "1990-01-01",
  "gender": "male",
  "bloodType": "O+",
  "address": "Kigali, Rwanda",
  "emergencyContact": {
    "name": "Jane",
    "phone": "+250..."
  }
}
```

### 2.2 Update Profile
**PUT** `/patient/profile`
**Request Body**:
```json
{
  "dateOfBirth": "1990-01-01",
  "gender": "male",
  "bloodType": "O+", // Optional
  "address": "Kigali",
  "emergencyContact": { "name": "Mom", "phone": "+2507..." }
}
```

### 2.3 Get Medical History
**GET** `/patient/medical-history`
**Response (200 OK)**:
```json
[
  {
    "historyId": "uuid",
    "condition": "Hypertension",
    "diagnosedDate": "2023-05-10",
    "notes": "Mild case",
    "status": "active"
  }
]
```

## 3. Doctors
Base Path: `/doctors`

### 3.1 List Doctors
**GET** `/doctors/public/search?specialty=Cardiology&name=Smith`
**Response (200 OK)**:
```json
[
  {
    "doctorId": "uuid",
    "firstName": "Alice",
    "lastName": "Smith",
    "specialty": "Cardiology",
    "consultationFee": 15000,
    "rating": 4.8
  }
]
```

### 3.2 Get Doctor Profile
**GET** `/doctors/public/:doctorId/profile`
**Response (200 OK)**:
```json
{
  "doctorId": "uuid",
  "bio": "Expert cardiologist...",
  "specialties": ["Cardiology"],
  "education": ["MD - University of Rwanda"],
  "languages": ["English", "Kinyarwanda"],
  "availability": [] // Basic availability info
}
```

## 4. Appointments
Base Path: `/appointments`

### 4.1 Book Appointment
**POST** `/appointments/book`
**Request Body**:
```json
{
  "doctorId": "uuid-of-doctor",
  "appointmentType": "consultation",
  "scheduledDate": "2026-03-10",
  "scheduledTime": "09:00:00"
}
```

### 4.2 Doctor Books for a Patient
**POST** `/appointments/doctor-book` (doctor)
The doctor identity is taken from the authenticated account, not the request body.
```json
{
  "patientId": "uuid-of-patient",
  "appointmentType": "consultation",
  "scheduledDate": "2026-03-10",
  "scheduledTime": "09:00:00"
}
```
The patient must be a registered patient and the requested time slot must be available.

### 4.3 Doctor Appointment Management
- Patients can list their bookings with **GET** `/appointments/my-appointments`, reschedule with **PUT** `/appointments/:appointmentId/reschedule`, and cancel with **PUT** `/appointments/:appointmentId/cancel`.
- **GET** `/appointments/doctor-appointments` lists the authenticated doctor's appointments.
- **PUT** `/appointments/:appointmentId/doctor-reschedule` with `scheduledDate` and `scheduledTime` reschedules an owned appointment.
- **PUT** `/appointments/:appointmentId/status` with `appointmentStatus` updates an owned appointment (`confirmed`, `in_progress`, `completed`, `cancelled`, or `no_show`, subject to valid status transitions).

Doctor cancellation changes the status to `cancelled`; the appointment record is retained.

## 5. Doctor Availability
Base Path: `/schedule`

### 5.1 Get Available Slots
**GET** `/schedule/slots/:doctorId/:date`
**Example**: `/schedule/slots/uuid/2026-03-10`
**Response (200 OK)**:
```json
[
  {
    "startTime": "2026-03-10T09:00:00Z",
    "endTime": "2026-03-10T09:30:00Z",
    "available": true
  },
  {
    "startTime": "2026-03-10T09:30:00Z",
    "endTime": "2026-03-10T10:00:00Z",
    "available": false // Booked
  }
]
```

## 6. Consultations
Base Path: `/consultation`

### 6.1 Create Consultation Note (Doctor)
**POST** `/consultation/consultations`
**Request Body**:
```json
{
  "appointmentId": "uuid",
  "interimNotes": "Observations and actions during an in-progress appointment."
}
```
Use `interimNotes` while the appointment is `in_progress`, or `finalNotes` after it is `completed`. Existing `notes` requests remain an alias for `finalNotes`.

### 6.2 Update Consultation Notes (Doctor)
**PATCH** `/consultation/consultations/:consultationId`
Send `interimNotes` while the appointment is in progress, or `finalNotes` after completion.

### 6.3 Get Consultation Details
**GET** `/consultation/consultations/:id`
**Response (200 OK)**:
```json
{
  "consultationId": "uuid",
  "interimNotes": "...",
  "finalNotes": "...",
  "doctor": { "firstName": "Alice" },
  "createdAt": "2026-03-10T10:00:00Z"
}
```

## 7. Invoices
Base Path: `/invoice`

### 7.1 Create Invoice (Doctor/Admin)
**POST** `/invoice/invoices`
**Request Body**:
```json
{
  "patientId": "uuid",
  "consultationId": "uuid", // Optional
  "amount": 15000,
  "currency": "RWF",
  "dueDate": "2026-03-20",
  "items": [
    { "description": "Consultation Fee", "amount": 15000, "quantity": 1 }
  ]
}
```

### 7.2 Get Patient Invoices
**GET** `/invoice/invoices/patient/:patientId`
**Response (200 OK)**:
```json
[
  {
    "invoiceId": "uuid",
    "amount": 15000,
    "status": "pending", // "pending", "paid", "overdue"
    "dueDate": "2026-03-20"
  }
]
```

## 8. Payments (Mobile Money - Rwanda)
Base Path: `/payments`

### 8.1 Initiate Payment
**POST** `/payments/initiate`
**Request Body**:
```json
{
  "invoiceId": "uuid-of-invoice",
  "phoneNumber": "250780000000", // Start with 250 (12 digits)
  "paymentMethod": "mtn_momo" // or "airtel_money"
}
```
**Response (200 OK)**:
```json
{
  "status": "pending",
  "message": "Payment initiated. Please confirm on your phone.",
  "referenceId": "momo-transaction-id"
}
```

### 8.2 Check Status
**GET** `/payments/status/:referenceId`
**Response**:
```json
{
  "status": "successful", // "pending", "failed"
  "providerRef": "12345678"
}
```

### 8.3 Webhooks (Public)
**POST** `/payments/webhook/mtn` or `/payments/webhook/airtel`
- Receives callback from provider.
- Verifies signature (if configured).
- Updates invoice status to `paid`.

## 9. Miscellaneous
Base Path: `/misc`

### 9.1 Get Specialties
**GET** `/misc/specialties`
**Response**: `["Cardiology", "Dermatology", "General Practice", ...]`

### 9.2 Health Check
**GET** `/health`
**Response**:
```json
{
  "status": "healthy",
  "timestamp": "2026-02-20T..."
}
```
