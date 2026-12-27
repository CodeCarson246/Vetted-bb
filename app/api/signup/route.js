import { createClient } from '@supabase/supabase-js'
import { validatePassword } from '@/lib/passwordPolicy'
import { rateLimit, clientIp } from '@/lib/rateLimit'
import { createNotification } from '@/lib/serverNotify'
import { TERMS_VERSION } from '@/lib/terms'
import { safeDisplayName } from '@/lib/displayName'
import { sendEmail } from '@/lib/serverEmail'
import { escapeHtml } from '@/lib/escapeHtml'

// Supabase could not send the confirmation email (its email settings, or the
// mail provider behind them). It then cancels the sign-up, so nothing was
// created. Seen as "Error sending confirmation email".
const EMAIL_FAILED = /error sending|confirmation email|smtp/i

function adminEmails() {
  return (process.env.ADMIN_EMAILS || '').split(',').map(s => s.trim()).filter(Boolean)
}

// Tell the admins, at most once an hour, so a broken email setup is found the
// day it breaks, not months later.
async function alertEmailFailure(detail) {
  try {
    if (!(await rateLimit('signup-email-alert:all', { limit: 1, windowMs: 60 * 60_000 }))) return
    await sendEmail({
      to: adminEmails(),
      subject: 'Vetted.bb: sign-ups are failing (confirmation email not sent)',
      html: `<div style="font-family:sans-serif;max-width:560px;line-height:1.5;color:#111827">
        <p><strong>Someone just tried to sign up with an email address and could not:</strong> Supabase could not send the confirmation email, so the account was not created.</p>
        <p>Supabase said: <code>${escapeHtml(detail)}</code></p>
        <p>Check Supabase &rarr; Authentication &rarr; Emails &rarr; SMTP Settings (username <code>resend</code>, host <code>smtp.resend.com</code>, port 465, and a current Resend API key as the password). Google sign-up is not affected.</p>
        <p style="color:#6b7280;font-size:12px">You get this at most once an hour while it keeps happening.</p>
      </div>`,
    })
  } catch (err) {
    console.error('[signup] could not send the admin alert:', err.message)
  }
}

// All signups go through here so the password policy is enforced
// server-side, not just in the form. The route validates against the same
// shared policy, then performs the Supabase signup (which still sends the
// confirmation email / returns a session as usual).
export async function POST(request) {
  try {
    if (!(await rateLimit(`signup:${clientIp(request)}`, { limit: 10, windowMs: 10 * 60_000 }))) {
      return Response.json({ error: 'Too many attempts. Please try again in a few minutes.' }, { status: 429 })
    }

    const body = await request.json()
    const email = String(body.email || '').trim().slice(0, 254)
    const password = String(body.password || '')
    // The name is shown to other people (in notifications and emails), so it
    // is stored as a name: one line, no links, a sensible length.
    const fullName = safeDisplayName(body.fullName, '')
    const role = ['freelancer', 'organisation'].includes(body.role) ? body.role : 'client'
    // Organisation sign-ups capture the organisation's name up front. It is
    // stashed in metadata so the organisation can be created the first time
    // they land signed in (after email confirmation), via create_organisation().
    const organisationName = role === 'organisation' ? String(body.organisationName || '').trim().slice(0, 160) : ''
    const organisationKind = role === 'organisation' && ['government', 'business', 'nonprofit', 'other'].includes(body.organisationKind)
      ? body.organisationKind : 'business'

    if (!email || !password) {
      return Response.json({ error: 'Email and password are required.' }, { status: 400 })
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return Response.json({ error: 'Please enter a valid email address.' }, { status: 400 })
    }
    if (password.length > 200) {
      return Response.json({ error: 'That password is too long.' }, { status: 400 })
    }
    if (role === 'organisation' && organisationName.length < 2) {
      return Response.json({ error: 'Please enter your organisation’s name.' }, { status: 400 })
    }

    // Terms acceptance is enforced in the form, and again here so it can't be
    // bypassed by posting directly to the API.
    if (body.agreedToTerms !== true) {
      return Response.json({ error: 'You must accept the Terms of Service to sign up.' }, { status: 400 })
    }

    const { valid } = validatePassword(password, { name: fullName, email })
    if (!valid) {
      return Response.json({
        error: 'Password must be at least 8 characters, include an uppercase letter and a mix of letters and numbers, and must not contain your name or email.',
      }, { status: 400 })
    }

    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    )
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        data: {
          full_name: fullName,
          role,
          terms_accepted_at: new Date().toISOString(),
          terms_accepted_version: TERMS_VERSION,
          ...(role === 'organisation' ? { organisation_name: organisationName, organisation_kind: organisationKind } : {}),
        },
      },
    })

    if (error) {
      if (EMAIL_FAILED.test(error.message || '')) {
        console.error('[signup] confirmation email failed:', error.message)
        await alertEmailFailure(error.message)
        return Response.json({
          error: 'We could not send your confirmation email, so your account was not created. Please try again in a few minutes, or sign up with Google instead.',
          code: 'email_failed',
        }, { status: 503 })
      }
      return Response.json({ error: error.message }, { status: 400 })
    }

    // Welcome notification waiting for them on first login (fire-and-forget)
    if (data.user?.id) {
      await createNotification(data.user.id, {
        type: 'welcome',
        title: 'Welcome to Vetted.bb',
        body: role === 'freelancer'
          ? 'Set up your profile, add your services, and start getting hired.'
          : role === 'organisation'
            ? 'Search the pool, enquire with professionals, and keep every quote in one place for your team.'
            : 'Find and hire verified professionals across Barbados.',
        link: role === 'organisation' ? '/organisation' : '/dashboard',
        dedupeKey: `welcome:${data.user.id}`,
      })
    }

    // session present → auto-confirm projects (client sets it and redirects);
    // null → email confirmation required (client shows the "check email" state).
    return Response.json({
      session: data.session
        ? { access_token: data.session.access_token, refresh_token: data.session.refresh_token }
        : null,
    })
  } catch (e) {
    return Response.json({ error: e.message }, { status: 500 })
  }
}
