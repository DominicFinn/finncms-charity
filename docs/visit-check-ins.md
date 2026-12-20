# Visit check-ins

Staff who visit people at home check in when they arrive and check out when they leave. If someone doesn't check out, the system alerts their contacts by text and then by phone. Each check-in is recorded against the session, along with every alert and who responded.

This supports a charity's lone working policy. It doesn't replace one, and it isn't an emergency service. It depends on mobile signal, Google Cloud and the alert provider all working. Contacts should know when to call 999.

## What happens

Times are for a visit due to finish at 14:30, with the default settings.

| Time | What happens |
| --- | --- |
| 14:30 | The staff member gets a text asking them to check out or add more time |
| 14:40 | The first contact gets a text with a link to confirm they're dealing with it |
| 14:50 | If they haven't confirmed, the second contact gets a phone call and presses 1 to confirm |
| 14:55, 15:00 | The second contact is called again |
| 15:05 | Both contacts are called |
| 15:10 | The visit is marked as unanswered. It stays red on the dashboard until someone closes it |

Alerts are sent by a job that runs every minute, so each can be up to a minute late.

- Checking out stops the alerts. Anyone already alerted gets a text to say so.
- Adding time starts the process again from the new finish time.
- Confirming stops further alerts, but the visit stays open until the staff member checks out or someone closes it with a note.
- If the text to the first contact fails, the second contact is called without waiting.
- If the staff member is one of the contacts, the other contact gets both the text and the calls.
- If a visit starts and nobody checks in, the staff member gets one text after 15 minutes. Nobody else is told.

Texts and calls name the staff member but never the client. Contacts sign in to see the address.

## Setting it up

You need an account with a provider that can send texts and make calls. Twilio is built in.

1. In Twilio, buy a number that can send texts and make calls. Twilio asks for identity documents for some countries' numbers, so allow time for that. A trial account can only contact numbers you've verified.
2. Add these to `functions/.env.<project id>`:

   ```
   ALERT_PROVIDER=twilio
   TWILIO_ACCOUNT_SID=AC...
   TWILIO_FROM_NUMBER=+44...
   ```

   Check that `APP_URL` in the same file is the address people use. The links and callbacks are built from it.
3. Store the auth token as a secret. Never put it in a file:

   ```sh
   npx firebase functions:secrets:set ALERT_PROVIDER_SECRET
   ```

4. Run `npm run deploy`.
5. On a system set up before this feature existed, add "See who is out on a visit, and follow up and close missed check-outs" to the right roles in Admin > Roles, and tick "Staff check in and out of visits here" for the client's home in Admin > Session locations. New installs have both.
6. Ask staff and contacts to add their mobile number on their Account page. Contacts need a role that can view clients and follow up visits.
7. In Admin > Visit check-ins, send yourself a test. Follow the link in the text and press 1 on the call. Then choose the two contacts and switch it on.

Send another test now and then, and after changing anything in Twilio. Change the contacts when one of them is away.

## Using another provider

The code that decides who to alert doesn't know about Twilio. A provider is one file that implements `AlertProvider` in `functions/src/alerts/provider.ts`:

| Method | What it does |
| --- | --- |
| `missingConfig()` | Lists settings that still need filling in. Shown to administrators |
| `sendSms()` | Sends a text. Throws if the provider refuses it |
| `placeCall()` | Phones someone, reads out the script and waits for them to press 1 |
| `parseCallback()` | Checks a callback is genuine and says what happened |

To add one:

1. Copy `functions/src/alerts/twilio.ts` and change it to call your provider.
2. Add it to `PROVIDERS` in `functions/src/alerts/index.ts`.
3. Set `ALERT_PROVIDER` to its `id`, and put its token in `ALERT_PROVIDER_SECRET`. Other settings go in `functions/.env.<project id>`.
4. Send a test. A test passed with one provider doesn't count for another.

`parseCallback()` must return `null` unless the request is proved to come from the provider, normally by checking its signature. Otherwise someone could silence an alert. Keep phone numbers out of error messages, because they end up in the logs.

## How it stays reliable

- The state of every visit is in Firestore. The job claims a step before sending, and if it dies part way the step is done again two minutes later. That can repeat an alert, but it doesn't lose one.
- The job records each run. If it hasn't run for five minutes, the check-in and visits pages say alerts aren't running. They can't tell anyone who isn't looking, so consider a Google Cloud alert on errors from the `visitalertsrun` function.
- Check-in and check-out are never queued while offline. They work or show an error straight away.
- A contact can't be deactivated or have their number removed while they're chosen. Other problems, such as a role change, show in Admin > Visit check-ins.

## Privacy

Mobile numbers are used only for these alerts. They're sent to the provider with the staff member's name and the finish time, so list the provider as a data processor and tell staff how their check-in times are used. The system doesn't track location.

Anonymising a client keeps the staff member, status and month of each check-in and removes the rest. A client can't be anonymised while someone is checked in to a visit with them.

Links in texts last 24 hours and can only confirm one alert. Opening a link does nothing until the button is pressed, because phones open links to preview them.

## Trying it locally

With the emulators running, the `log` provider writes texts and calls to the functions log instead of sending them, and tests pass by themselves. The emulator doesn't run scheduled jobs, so the pages say alerts aren't running and nothing escalates on its own. Pressing "Send me a test" in Admin > Visit check-ins runs the job once. `functions/test/visits.emulator.test.ts` covers the whole process.
