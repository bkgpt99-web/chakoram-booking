import {readdir,access} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
for(const dir of ['public','server','netlify/functions'])for(const name of await readdir(dir)){
 if(/\.(mjs|js)$/.test(name))execFileSync(process.execPath,['--check',resolve(dir,name)],{stdio:'inherit'});
}
for(const name of ['public/index.html','public/guest.html','public/my-stay.js','public/my-stay.css','server/guest-access.mjs','supabase/migrations/20261218014741_guest_access_room_only.sql','public/admin.html','database/setup.sql','database/migrations/002_owner_push.sql','supabase/migrations/20261116160951_owner_booking_details.sql','supabase/migrations/20261118154333_owner_mixed_room_booking.sql',
  'public/owner.webmanifest','public/assets/owner-192.png','public/assets/owner-512.png','supabase/migrations/20261121073551_owner_payment_collections.sql','supabase/migrations/20261122104009_owner_booking_wall.sql','supabase/migrations/20261126072259_owner_meal_plans.sql','supabase/migrations/20261127013640_owner_kpi_dashboard.sql','supabase/migrations/20261215002618_owner_payment_discounts.sql','public/owner-payments.js','supabase/migrations/20261216121332_owner_group_stay_times.sql','supabase/migrations/20261216133110_owner_breakfast_checkout.sql','supabase/migrations/20261216140115_group_minimum_twelve.sql','supabase/migrations/20261216143655_group_minimum_nightly_price.sql','public/stay.js','public/owner-kpi.js','public/kpi-capture.js','server/kpi.mjs','public/booking-tools.js','public/owner-calculator.js','netlify.toml'])await access(name);
console.log('Booking engine validated. Public assets: public/; server functions: netlify/functions/.');
