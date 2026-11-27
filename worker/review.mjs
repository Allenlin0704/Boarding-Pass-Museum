import { isSA, isAdmin, reply } from './security.mjs';
import { ISO_COUNTRY_CODES } from './iso-country-codes.mjs';
const normalizedCode=value=>String(value??'').trim().toUpperCase();
const validCatalogCode=value=>typeof value==='string'&&value.length<=6&&(/^[A-Z0-9-]*$/.test(value.trim().toUpperCase()));
const validCountry=value=>typeof value==='string'&&ISO_COUNTRY_CODES.has(value);
const validTicketImage=value=>typeof value==='string'&&/^https:\/\/images\.bpmuseum\.org\.cn\/tickets\/[a-zA-Z0-9.-]+\.(?:webp|jpg)$/.test(value);
const checkTicketImage=async(env,image)=>{
  if(!validTicketImage(image))return {ok:false,unavailable:false};
  try{const object=await env.IMAGES?.head?.(new URL(image).pathname.replace(/^\//,''));const expected=image.endsWith('.webp')?'image/webp':'image/jpeg';return {ok:!!object&&Number.isFinite(Number(object.size))&&Number(object.size)<=1024*1024&&object.httpMetadata?.contentType===expected,unavailable:false};}
  catch{return {ok:false,unavailable:true};}
};
export async function reviewRoute(request,env,url,user) {
  const path=url.pathname;
  if(request.method==='GET'&&path==='/api/public/stats') {
    const [users,exhibits,reviewQueue]=await Promise.all([
      env.DB.prepare('SELECT COUNT(*) AS total FROM users WHERE deleted_at IS NULL').first(),
      env.DB.prepare('SELECT COUNT(*) AS total FROM flights').first(),
      env.DB.prepare("SELECT COUNT(*) AS total FROM flights WHERE status='screening'").first()
    ]);
    return new Response(JSON.stringify({registered_users:Number(users?.total||0),retained_submissions:Number(exhibits?.total||0),review_queue_submissions:Number(reviewQueue?.total||0),updated_at:new Date().toISOString()}),{headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'public, max-age=300'}});
  }
  if(request.method==='GET'&&path==='/api/my/annual-report') {
    if(!user)return reply({error:'请先登录'},401);
    const year=Number(url.searchParams.get('year'));
    const currentYear=Number(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Shanghai',year:'numeric'}).format(new Date()));
    if(!Number.isInteger(year)||year<2000||year>currentYear)return reply({error:'年份无效'},400);
    const periodStart=`${year}-01-01`,periodEnd=`${year+1}-01-01`;
    const summary=await env.DB.prepare(`SELECT COUNT(*) AS submitted, SUM(CASE WHEN status='approved' THEN 1 ELSE 0 END) AS approved,
      SUM(CASE WHEN status='screening' THEN 1 ELSE 0 END) AS screening,
      SUM(CASE WHEN submission_type='rail_ticket' THEN 1 ELSE 0 END) AS rail_tickets,
      SUM(CASE WHEN submission_type='metro_ticket' THEN 1 ELSE 0 END) AS metro_tickets
      FROM flights WHERE user_id=? AND date>=? AND date<?`).bind(user.id,periodStart,periodEnd).first();
    const airline=await env.DB.prepare(`SELECT airline,COUNT(*) AS count FROM flights WHERE user_id=? AND status='approved' AND date>=? AND date<? AND airline!='' GROUP BY airline ORDER BY count DESC,airline LIMIT 1`).bind(user.id,periodStart,periodEnd).first();
    const route=await env.DB.prepare(`SELECT airport,route,flight,date FROM flights WHERE user_id=? AND status='approved' AND date>=? AND date<? ORDER BY date,id LIMIT 1`).bind(user.id,periodStart,periodEnd).first();
    const airports=await env.DB.prepare(`SELECT airport FROM flights WHERE user_id=? AND status='approved' AND date>=? AND date<? AND airport!='' GROUP BY airport ORDER BY airport LIMIT 12`).bind(user.id,periodStart,periodEnd).all();
    return reply({year,username:user.username,submitted:Number(summary?.submitted||0),approved:Number(summary?.approved||0),screening:Number(summary?.screening||0),rail_tickets:Number(summary?.rail_tickets||0),metro_tickets:Number(summary?.metro_tickets||0),top_airline:airline?.airline||'',top_airline_count:Number(airline?.count||0),first_trip:route||null,airports:(airports.results||[]).map(row=>row.airport)});
  }
  if(request.method==='GET'&&path==='/api/admin-recruitment') {
    const setting=await env.DB.prepare("SELECT value FROM site_settings WHERE key='admin_recruitment_open'").first();
    return reply({open:setting?.value!=='0',eligible:user?.role==='user'});
  }
  if(request.method==='GET'&&path==='/api/sa/admin-recruitment') {
    if(!isSA(user))return reply({error:'No permission'},403);
    const setting=await env.DB.prepare("SELECT value,updated_at FROM site_settings WHERE key='admin_recruitment_open'").first();
    return reply({open:setting?.value!=='0',updated_at:setting?.updated_at||null});
  }
  if(request.method==='GET'&&/^\/api\/flight\/\d+$/.test(path)) {
    const flight=await env.DB.prepare("SELECT flights.*,CASE WHEN users.deleted_at IS NOT NULL THEN '账号已注销' ELSE users.username END AS username FROM flights LEFT JOIN users ON users.id=flights.user_id WHERE flights.id=?").bind(Number(path.split('/').pop())).first();
    if(!flight || (flight.status!=='approved' && !isSA(user) && Number(user?.id)!==Number(flight.user_id) && !(isAdmin(user)&&Number(flight.reviewer_id)===Number(user.id)))) return reply({error:'展品不存在'},404);
    // Never return internal reviewer, rules-consent, or retention columns from a public response.
    // Appeal reasons are private to the submitter and SA, even when the exhibit is public.
    const result={
      id:flight.id,user_id:flight.user_id,airline:flight.airline,flight:flight.flight,route:flight.route,
      date:flight.date,aircraft:flight.aircraft,airport:flight.airport,issue_airport:flight.issue_airport,
      image:flight.image,story:flight.story,status:flight.status,submission_type:flight.submission_type,
      ticket_format:flight.ticket_format,departure_country:flight.departure_country,arrival_country:flight.arrival_country,
      ticket_category:flight.ticket_category||'',
      special_tags:flight.special_tags,route_scope:flight.route_scope,cabin_class:flight.cabin_class,
      cabin_class_verified:flight.cabin_class_verified,airline_iata:flight.airline_iata,airline_icao:flight.airline_icao,
      airport_iata:flight.airport_iata,airport_icao:flight.airport_icao,social_share_consent:flight.social_share_consent,
      username:flight.username
    };
    const owner=Number(user?.id)===Number(flight.user_id),sa=isSA(user);
    const assignedAdmin=isAdmin(user)&&Number(flight.reviewer_id)===Number(user.id);
    if(owner||sa||assignedAdmin)result.reject_reason=flight.reject_reason;
    if(owner||sa) {
      const appeal=await env.DB.prepare('SELECT reason,status FROM appeals WHERE flight_id=? ORDER BY id DESC LIMIT 1').bind(flight.id).first();
      if(appeal){result.appeal_reason=appeal.reason;result.appeal_status=appeal.status;}
    }
    return reply(result);
  }
  if(request.method==='GET'&&path==='/api/sa/flight-corrections') {
    if(!isSA(user)) return reply({error:'No permission'},403);
    const result=await env.DB.prepare("SELECT c.*,f.airline,f.flight,f.date,u.username FROM flight_corrections c JOIN flights f ON f.id=c.flight_id JOIN users u ON u.id=c.user_id WHERE c.status='pending' ORDER BY c.created_at ASC").all();
    return reply(result.results||[]);
  }
  if(path==='/api/sa/reviewer-schedule'&&request.method==='GET') {
    if(!isSA(user))return reply({error:'No permission'},403);
    const rows=await env.DB.prepare(`SELECT u.id,u.username,u.role,COALESCE(s.active,0) AS active,COALESCE(s.allocation_percent,0) AS allocation_percent,COALESCE(s.sort_order,9999) AS sort_order FROM users u LEFT JOIN reviewer_schedule s ON s.user_id=u.id WHERE u.role='administrator' OR (u.id=1 AND u.role='superadministrator') ORDER BY active DESC,sort_order,u.id`).all();
    return reply(rows.results||[]);
  }
  if(request.method!=='POST') return null;
  if(path==='/api/sa/admin-recruitment') {
    if(!isSA(user))return reply({error:'No permission'},403);
    const body=await request.json();
    if(typeof body.open!=='boolean')return reply({error:'请指定是否开放管理员申请'},400);
    await env.DB.prepare(`INSERT INTO site_settings(key,value,updated_at) VALUES('admin_recruitment_open',?,CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=CURRENT_TIMESTAMP`).bind(body.open?'1':'0').run();
    return reply({success:true,open:body.open});
  }
  if(path==='/api/sa/reviewer-schedule') {
    if(!isSA(user))return reply({error:'No permission'},403);
    const body=await request.json(),allocations=body.reviewer_allocations;
    if(!Array.isArray(allocations)||!allocations.length||allocations.length>100||allocations.some(row=>!Number.isSafeInteger(Number(row?.user_id))||!Number.isInteger(row?.percent)||row.percent<0||row.percent>100)||new Set(allocations.map(row=>Number(row.user_id))).size!==allocations.length)return reply({error:'请检查每位审核人的分配比例'},400);
    if(allocations.reduce((sum,row)=>sum+row.percent,0)!==100)return reply({error:'审核比例总和必须正好为 100%'},400);
    for(const row of allocations){const eligible=await env.DB.prepare("SELECT id FROM users WHERE id=? AND (role='administrator' OR (id=1 AND role='superadministrator'))").bind(Number(row.user_id)).first();if(!eligible)return reply({error:'排班成员必须是普通管理员或站主账号'},400);}
    const statements=[env.DB.prepare('DELETE FROM reviewer_schedule')];
    allocations.forEach((row,index)=>statements.push(env.DB.prepare('INSERT INTO reviewer_schedule(user_id,active,sort_order,allocation_percent,updated_at) VALUES(?,?,?,?,CURRENT_TIMESTAMP)').bind(Number(row.user_id),row.percent>0?1:0,index,row.percent)));
    await env.DB.batch(statements);return reply({success:true});
  }
  if(path==='/api/submit') {
    const body=await request.clone().json();
    if(body.rules_consent!==true)return reply({error:'请先阅读并同意投稿条例'},400);
    if(body.social_share_consent!==undefined&&typeof body.social_share_consent!=='boolean')return reply({error:'社交媒体分享授权格式无效'},400);
    const submissionType=body.submission_type||'boarding_pass';
    const transit=submissionType==='rail_ticket'||submissionType==='metro_ticket';
    const metro=submissionType==='metro_ticket';
    for(const key of ['airline','flight','airport','date','image']) if(typeof body[key]!=='string'||!body[key].trim())return reply({error:'请完整填写运营公司、班次、出发地点、日期并上传图片'},400);
    const optionalCode=(value,max)=>value===undefined||value===''?'':typeof value==='string'&&new RegExp(`^[A-Za-z0-9-]{1,${max}}$`).test(value)?value.toUpperCase():null;
    const airlineIata=optionalCode(body.airline_iata,6),airlineIcao=optionalCode(body.airline_icao,6),airportIata=optionalCode(body.airport_iata,6),airportIcao=optionalCode(body.airport_icao,6);
    const routeScope=transit?'':String(body.route_scope||'domestic');
    const cabinClass=transit?'':String(body.cabin_class||'');
    const ticketCategory=String(body.ticket_category||'');
    const allowedTags=['business','premium_economy','first_class','silver','gold','platinum','special_assistance','transfer','other','two_cabin'];
    const localScope=metro||(!transit&&routeScope==='domestic');
    const validCategory=submissionType==='rail_ticket'?['train_ticket','reimbursement_voucher','other'].includes(ticketCategory):submissionType==='metro_ticket'?['single_trip','day_1','day_2','day_3','monthly','other'].includes(ticketCategory):ticketCategory==='';
    if([airlineIata,airlineIcao,airportIata,airportIcao].includes(null)||!['boarding_pass','rail_ticket','metro_ticket'].includes(submissionType)||!validCategory||!['paper','digital'].includes(body.ticket_format||'paper')||(!transit&&!['domestic','international','regional'].includes(routeScope))||(!transit&&!['economy','premium_economy','business','first_class','other'].includes(cabinClass))||body.airline.length>200||body.flight.length>30||body.airport.length>200||String(body.story||'').length>5000||!validTicketImage(body.image)||!/^\d{4}-\d{2}-\d{2}$/.test(body.date)||!Number.isFinite(Date.parse(body.date))||!Array.isArray(body.special_tags||[])||!(body.special_tags||[]).every(tag=>allowedTags.includes(tag))||!validCountry(body.departure_country)||(!localScope&&!validCountry(body.arrival_country))||(transit&&!body.route))return reply({error:'投稿格式无效，请选择有效票种并填写有效资料'},400);
    const checked=await checkTicketImage(env,body.image);
    if(checked.unavailable)return reply({error:'图片服务暂不可用，请稍后重试'},503);
    if(!checked.ok)return reply({error:'请先上传有效的 1280px、1 MB 以内 WebP 或 JPEG 图片'},413);
    // Staff submissions always go to the SA queue. The SA's own submission is
    // assigned to account 1 as well, so it remains an explicit self-review.
    const admins=isAdmin(user)
      ? {id:1}
      : await env.DB.prepare(`SELECT u.id FROM reviewer_schedule s JOIN users u ON u.id=s.user_id WHERE s.active=1 AND s.allocation_percent>0 AND (u.role='administrator' OR (u.id=1 AND u.role='superadministrator')) ORDER BY (SELECT COUNT(*) FROM flights WHERE reviewer_id=u.id AND created_at>=s.updated_at)*1.0/s.allocation_percent,s.sort_order,u.id LIMIT 1`).first();
    const shareConsent=body.social_share_consent===true?1:0;
    const inserted=await env.DB.prepare(`INSERT INTO flights(user_id,airline,flight,route,date,aircraft,airport,issue_airport,image,story,status,reviewer_id,submission_type,ticket_format,ticket_category,cabin_class,cabin_class_verified,departure_country,arrival_country,special_tags,social_share_consent,social_share_consent_updated_at,rules_consent,airline_iata,airline_icao,airport_iata,airport_icao,route_scope) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CASE WHEN ?=1 THEN CURRENT_TIMESTAMP ELSE NULL END,?,?,?,?,?,?)`)
      .bind(user.id,body.airline,body.flight,String(body.route||''),body.date,String(body.aircraft||''),body.airport,String(body.issue_airport||''),body.image,String(body.story||''),'screening',admins?.id??null,body.submission_type||'boarding_pass',body.ticket_format||'paper',ticketCategory,cabinClass,transit?0:1,String(body.departure_country||''),localScope?'':String(body.arrival_country||''),JSON.stringify(body.special_tags||[]),shareConsent,shareConsent,1,airlineIata,airlineIcao,airportIata,airportIcao,routeScope).run();
    const exif=body.exif_metadata&&typeof body.exif_metadata==='object'&&!Array.isArray(body.exif_metadata)?body.exif_metadata:null;
    if(exif){
      const safe={},keys=['camera_make','camera_model','software','date_taken','digitized_at'];
      for(const key of keys)if(typeof exif[key]==='string'&&exif[key].trim())safe[key]=exif[key].replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,120);
      if(exif.gps_data_present===true)safe.gps_data_present=true;
      if(Object.keys(safe).length)await env.DB.prepare('INSERT INTO flight_exif(flight_id,metadata_json) VALUES(?,?)').bind(inserted.meta.last_row_id,JSON.stringify(safe)).run();
    }
    return reply({success:true,flight_id:inserted.meta.last_row_id});
  }

  if(path==='/api/my/social-share') {
    const body=await request.json(),flightId=Number(body.flight_id),enabled=body.enabled;
    if(!Number.isSafeInteger(flightId)||flightId<=0||typeof enabled!=='boolean')return reply({error:'授权设置格式无效'},400);
    const flight=await env.DB.prepare('SELECT status FROM flights WHERE id=? AND user_id=?').bind(flightId,user.id).first();
    if(!flight)return reply({error:'展品不存在或不属于你'},404);
    if(enabled&&flight.status!=='approved')return reply({error:'展品通过审核并公开展出后才能开启分享授权'},409);
    await env.DB.prepare('UPDATE flights SET social_share_consent=?,social_share_consent_updated_at=CURRENT_TIMESTAMP WHERE id=? AND user_id=?').bind(enabled?1:0,flightId,user.id).run();
    return reply({success:true,enabled});
  }

  const reviewPaths=['/api/admin/approve','/api/admin/reject','/api/sa/approve','/api/sa/reject'];
  if(reviewPaths.includes(path)) {
    if(!isAdmin(user)) return reply({error:'No permission'},403);
    const body=await request.json(); const id=Number(body.flight_id);
    const flight=await env.DB.prepare('SELECT * FROM flights WHERE id=?').bind(id).first();
    if(!flight) return reply({error:'展品不存在'},404);
    const status=path.endsWith('/approve')?'approved':'rejected';
    if(!isSA(user)&&(flight.status!=='screening'||Number(flight.reviewer_id)!==Number(user.id))) return reply({error:'只能审核分配给自己的待审展品'},403);
    if(flight.status===status) return reply({error:'稿件已经处于该状态'},409);
    const reason=String(body.reason||'').trim();
    if(status==='rejected'&&(!/^【(投稿基本要求|隐私守护规范|审核流程)】.+/s.test(reason)||reason.length>2000)) return reply({error:'拒绝展品必须填写条例条款及原因'},400);
    // Conditional write and audit insert share one transaction; duplicate or stale actions do not count.
    const updates=[env.DB.prepare(`UPDATE flights SET status=?,reject_reason=?,reviewer_id=?,rejected_at=? WHERE id=? AND status=? AND (?=1 OR reviewer_id IS ?)`)
      .bind(status,status==='rejected'?reason:null,user.id,status==='rejected'&&isSA(user)?new Date().toISOString().replace('T',' ').replace(/\.\d{3}Z$/,''):null,id,flight.status,Number(isSA(user)),user.id),
      env.DB.prepare(`INSERT INTO flight_reviews(flight_id,user_id,reviewer_id,previous_status,status,reason)
      SELECT ?,?,?,?,?,? WHERE changes()>0 AND ?!=?`).bind(id,flight.user_id,user.id,flight.status,status,reason,flight.status,status)];
    updates.push(env.DB.prepare('DELETE FROM flight_exif WHERE flight_id=?').bind(id));
    if(status==='approved') updates.push(env.DB.prepare(`INSERT OR IGNORE INTO flight_approvals(flight_id,user_id,approved_at,submitted_at,airline,airport,flight_date)
      SELECT id,user_id,datetime('now'),created_at,airline,airport,date FROM flights WHERE id=? AND status='approved'`).bind(id));
    const results=await env.DB.batch(updates);
    if(!results[0].meta.changes) return reply({error:'展品状态已变化，请刷新后重试'},409);
    return reply({success:true});
  }
  if(path==='/api/my/withdraw') {
    const body=await request.json();
    const result=await env.DB.prepare("UPDATE flights SET status='hidden' WHERE id=? AND user_id=? AND status!='hidden'").bind(Number(body.flight_id),user.id).run();
    return result.meta.changes?reply({success:true}):reply({error:'展品不存在、不属于你或已下架'},409);
  }
  if(path==='/api/my/bulk'&&request.method==='POST') {
    const body=await request.json(),action=body.action,ids=body.flight_ids;
    if(!['withdraw','restore','delete_hidden'].includes(action)||!Array.isArray(ids)||ids.length<1||ids.length>50||ids.some(id=>!Number.isSafeInteger(Number(id))||Number(id)<=0))return reply({error:'批量操作格式无效（每次最多选择 50 件展品）'},400);
    const flightIds=[...new Set(ids.map(Number))];
    let updated=0,deleted=0;const processed=[];
    if(action==='withdraw') {
      const marks=flightIds.map(()=>'?').join(',');
      const result=await env.DB.prepare(`UPDATE flights SET status='hidden' WHERE user_id=? AND status!='hidden' AND id IN (${marks}) RETURNING id`).bind(user.id,...flightIds).all();
      processed.push(...(result.results||[]).map(row=>Number(row.id)));updated=processed.length;
    } else if(action==='restore') {
      for(const flightId of flightIds) {
        const reviewer=isAdmin(user)?{id:1}:await env.DB.prepare(`SELECT u.id FROM reviewer_schedule s JOIN users u ON u.id=s.user_id
          WHERE s.active=1 AND (u.role='administrator' OR (u.id=1 AND u.role='superadministrator'))
          ORDER BY (SELECT COUNT(*) FROM flights WHERE status='screening' AND reviewer_id=u.id),s.sort_order,u.id LIMIT 1`).first();
        const result=await env.DB.prepare("UPDATE flights SET status='screening',reject_reason=NULL,reviewer_id=? WHERE id=? AND user_id=? AND status='hidden'").bind(reviewer?.id??null,flightId,user.id).run();
        if(result.meta.changes){updated++;processed.push(flightId);}
      }
    } else {
      for(const flightId of flightIds) {
        const flight=await env.DB.prepare("SELECT id,image FROM flights WHERE id=? AND user_id=? AND status='hidden'").bind(flightId,user.id).first();
        if(!flight)continue;
        let objectKey=null;
        try {
          const imageUrl=new URL(String(flight.image||''));
          const match=imageUrl.hostname==='images.bpmuseum.org.cn'&&imageUrl.pathname.match(/^\/tickets\/([a-zA-Z0-9.-]+\.(?:webp|jpg))$/);
          if(match)objectKey=`tickets/${match[1]}`;
        } catch {}
        const ownedHidden="EXISTS(SELECT 1 FROM flights WHERE id=? AND user_id=? AND status='hidden')";
        const statements=[];
        if(objectKey)statements.push(env.DB.prepare(`INSERT OR IGNORE INTO r2_cleanup_queue(object_key) SELECT ? WHERE ${ownedHidden}`).bind(objectKey,flightId,user.id));
        for(const table of ['favorites','appeals','flight_corrections','flight_reviews','flight_approvals','flight_submissions','flight_story_translations']) {
          statements.push(env.DB.prepare(`DELETE FROM ${table} WHERE flight_id=? AND ${ownedHidden}`).bind(flightId,flightId,user.id));
        }
        statements.push(env.DB.prepare(`DELETE FROM flights WHERE id=? AND user_id=? AND status='hidden'`).bind(flightId,user.id));
        const results=await env.DB.batch(statements);
        if(results.at(-1)?.meta?.changes)deleted++;
      }
    }
    return reply({success:true,updated,deleted,skipped:flightIds.length-updated-deleted,processed_flight_ids:processed});
  }
  if(path==='/api/my/restore') {
    const body=await request.json(),flightId=Number(body.flight_id);
    if(!Number.isSafeInteger(flightId)||flightId<=0)return reply({error:'无效的展品 ID'},400);
    const reviewer=isAdmin(user)?{id:1}:await env.DB.prepare(`SELECT u.id FROM reviewer_schedule s JOIN users u ON u.id=s.user_id
      WHERE s.active=1 AND (u.role='administrator' OR (u.id=1 AND u.role='superadministrator'))
      ORDER BY (SELECT COUNT(*) FROM flights WHERE status='screening' AND reviewer_id=u.id),s.sort_order,u.id LIMIT 1`).first();
    const result=await env.DB.prepare("UPDATE flights SET status='screening',reject_reason=NULL,reviewer_id=? WHERE id=? AND user_id=? AND status='hidden'")
      .bind(reviewer?.id??null,flightId,user.id).run();
    return result.meta.changes?reply({success:true}):reply({error:'展品不存在、不属于你或已下架'},409);
  }
  if(path==='/api/flight/correction') {
    const body=await request.json(),flightId=Number(body.flight_id),message=String(body.message||'').trim();
    if(!Number.isInteger(flightId)||!message||message.length>2000)return reply({error:'请填写纠错内容（不超过2000字）'},400);
    const flight=await env.DB.prepare("SELECT id FROM flights WHERE id=? AND user_id=? AND status='approved'").bind(flightId,user.id).first();
    if(!flight)return reply({error:'只能为自己的已展出投稿提交纠错'},403);
    const pending=await env.DB.prepare("SELECT id FROM flight_corrections WHERE flight_id=? AND user_id=? AND status='pending'").bind(flightId,user.id).first();
    if(pending)return reply({error:'这件展品已有待处理纠错'},409);
    await env.DB.prepare("INSERT INTO flight_corrections(flight_id,user_id,message) VALUES(?,?,?)").bind(flightId,user.id,message).run();
    await env.DB.prepare("INSERT INTO notifications(user_id,content) VALUES(1,?)").bind(`展品 #${flightId} 收到用户纠错，请在 SA 控制台查看。`).run();
    return reply({success:true});
  }
  if(path==='/api/sa/flight-corrections/resolve') {
    if(!isSA(user))return reply({error:'No permission'},403);
    const body=await request.json(),id=Number(body.correction_id),status=body.status,decision=String(body.decision||'').trim();
    if(!Number.isInteger(id)||!['accepted','dismissed'].includes(status)||!decision||decision.length>2000)return reply({error:'处理信息无效'},400);
    const correction=await env.DB.prepare("SELECT * FROM flight_corrections WHERE id=? AND status='pending'").bind(id).first();
    if(!correction)return reply({error:'纠错不存在或已处理'},409);
    const updates=body.flight_updates;
    const fields=['submission_type','ticket_format','ticket_category','cabin_class','special_tags','airline','airline_iata','airline_icao','flight','airport','airport_iata','airport_icao','date','route','route_scope','departure_country','arrival_country','image','story'];
    if(updates!==undefined){
      if(status!=='accepted'||!updates||typeof updates!=='object'||Array.isArray(updates))return reply({error:'纠错修改信息无效'},400);
      for(const field of fields)if(updates[field]!==undefined&&typeof updates[field]!=='string')return reply({error:'展品字段格式错误'},400);
      for(const field of ['airline_iata','airline_icao','airport_iata','airport_icao'])if(updates[field]!==undefined&&!validCatalogCode(updates[field]))return reply({error:'航司或机场代码格式错误'},400);
      for(const field of ['departure_country','arrival_country'])if(updates[field]!==undefined&&updates[field]!==''&&!validCountry(updates[field]))return reply({error:'国家或地区必须使用 ISO 3166-1 两位代码'},400);
      if(updates.submission_type!==undefined&&!['boarding_pass','rail_ticket','metro_ticket'].includes(updates.submission_type))return reply({error:'投稿类型无效'},400);
      if(updates.ticket_format!==undefined&&!['paper','digital'].includes(updates.ticket_format))return reply({error:'票据形式无效'},400);
      if(updates.cabin_class!==undefined&&!['','economy','premium_economy','business','first_class','other'].includes(updates.cabin_class))return reply({error:'舱等无效'},400);
      const allowedTags=['business','premium_economy','first_class','silver','gold','platinum','special_assistance','transfer','other','two_cabin'];
      if(updates.special_tags!==undefined){let tags;try{tags=JSON.parse(updates.special_tags);}catch{return reply({error:'行李标记格式无效'},400);}if(!Array.isArray(tags)||!tags.every(tag=>allowedTags.includes(tag)))return reply({error:'行李标记无效'},400);}
      if(updates.route_scope!==undefined&&!['','domestic','international','regional'].includes(updates.route_scope))return reply({error:'航线范围无效'},400);
      if((updates.airline||'').length>200||(updates.flight||'').length>30||(updates.airport||'').length>200||(updates.route||'').length>200||(updates.departure_country||'').length>100||(updates.arrival_country||'').length>100||(updates.story||'').length>5000)return reply({error:'展品字段超出长度限制'},400);
    }
    const statements=[env.DB.prepare("UPDATE flight_corrections SET status=?,decision=?,resolved_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").bind(status,decision,id)];
    if(updates){
      const existing=await env.DB.prepare('SELECT * FROM flights WHERE id=?').bind(correction.flight_id).first();
      if(!existing)return reply({error:'关联展品不存在'},404);
      const value=field=>updates[field]===undefined?(existing[field]??''):updates[field];
      if(value('submission_type')==='rail_ticket'&&!['train_ticket','reimbursement_voucher','other'].includes(value('ticket_category')))return reply({error:'火车票票种无效'},400);
      if(value('submission_type')==='metro_ticket'&&!['single_trip','day_1','day_2','day_3','monthly','other'].includes(value('ticket_category')))return reply({error:'地铁票票种无效'},400);
      if(value('submission_type')==='boarding_pass'&&value('ticket_category'))return reply({error:'登机牌不能设置车票类别'},400);
      if(!['rail_ticket','metro_ticket'].includes(value('submission_type'))&&!['economy','premium_economy','business','first_class','other'].includes(value('cabin_class')))return reply({error:'请核对并选择舱等'},400);
      if(!['rail_ticket','metro_ticket'].includes(value('submission_type'))&&!['economy','premium_economy','business','first_class','other'].includes(value('cabin_class')))return reply({error:'请核对并选择舱等'},400);
      {
        const checked=await checkTicketImage(env,value('image'));
        if(checked.unavailable)return reply({error:'图片服务暂不可用，请稍后重试'},503);
        if(!checked.ok)return reply({error:'请先上传有效的 1280px、1 MB 以内 WebP 或 JPEG 图片'},413);
      }
      statements.push(env.DB.prepare("UPDATE flights SET submission_type=?,ticket_format=?,ticket_category=?,cabin_class=?,cabin_class_verified=CASE WHEN ?=1 THEN 1 ELSE cabin_class_verified END,special_tags=?,airline=?,airline_iata=?,airline_icao=?,flight=?,airport=?,airport_iata=?,airport_icao=?,date=?,route=?,route_scope=?,departure_country=?,arrival_country=?,image=?,story=? WHERE id=? AND EXISTS(SELECT 1 FROM flight_corrections WHERE id=? AND status='accepted')")
        .bind(value('submission_type'),value('ticket_format'),value('ticket_category'),value('cabin_class'),updates.cabin_class!==undefined&&!['rail_ticket','metro_ticket'].includes(value('submission_type'))?1:0,value('special_tags'),value('airline'),normalizedCode(value('airline_iata')),normalizedCode(value('airline_icao')),value('flight'),value('airport'),normalizedCode(value('airport_iata')),normalizedCode(value('airport_icao')),value('date'),value('route'),value('route_scope'),value('departure_country'),value('arrival_country'),value('image'),value('story'),correction.flight_id,id));
    }
    statements.push(env.DB.prepare("INSERT INTO notifications(user_id,content) SELECT ?,? WHERE changes()>0").bind(correction.user_id,`你对展品 #${correction.flight_id} 的纠错已${status==='accepted'?'采纳':'处理'}：${decision}`));
    const results=await env.DB.batch(statements);
    return results[0].meta.changes?reply({success:true}):reply({error:'处理状态已变化，请刷新'},409);
  }
  if(path==='/api/account/admin-request') {
    const recruitment=await env.DB.prepare("SELECT value FROM site_settings WHERE key='admin_recruitment_open'").first();
    if(recruitment?.value==='0')return reply({error:'目前暂停接收管理员申请，请稍后再试'},403);
    const body=await request.json(); const reason=String(body.reason||'').trim(),social=String(body.social||'').trim();
    if(!reason||!social||reason.length>2000||social.length>300) return reply({error:'请填写申请理由和社交账号（理由不超过2000字）'},400);
    if(user.role!=='user') return reply({error:'你已是管理员'},409);
    const pending=await env.DB.prepare("SELECT id FROM admin_requests WHERE user_id=? AND status='pending'").bind(user.id).first();
    if(pending) return reply({error:'已有待处理申请'},409);
    await env.DB.prepare('INSERT INTO admin_requests(user_id,reason,social) VALUES(?,?,?)').bind(user.id,reason,social).run();return reply({success:true});
  }
  if(path==='/api/sa/admin-request/approve'||path==='/api/sa/admin-request/reject') {
    const body=await request.json();
    const application=await env.DB.prepare("SELECT * FROM admin_requests WHERE id=? AND status='pending'").bind(Number(body.request_id)).first();
    if(!application) return reply({error:'申请不存在或已处理'},409);
    if(Number(application.user_id)===1) return reply({error:'不能通过申请修改站主身份'},403);
    if(body.user_id!==undefined&&Number(body.user_id)!==Number(application.user_id)) return reply({error:'申请人不匹配'},400);
    const approved=path.endsWith('/approve');
    const statements=[env.DB.prepare("UPDATE admin_requests SET status=? WHERE id=? AND status='pending'").bind(approved?'approved':'rejected',application.id)];
    if(approved) statements.push(env.DB.prepare("UPDATE users SET role='administrator' WHERE id=? AND role='user' AND EXISTS(SELECT 1 FROM admin_requests WHERE id=? AND status='approved')").bind(application.user_id,application.id),env.DB.prepare('INSERT OR IGNORE INTO admin_memberships(user_id) VALUES(?)').bind(application.user_id),env.DB.prepare("INSERT INTO notifications(user_id,content) VALUES(?,'管理员申请已通过。请手动输入 https://admin.bpmuseum.org.cn 进入管理员中心，使用账户密码首次登录。')").bind(application.user_id));
    await env.DB.batch(statements);return reply({success:true});
  }
  if(path==='/api/admin/edit') {
    if(!isAdmin(user))return reply({error:'No permission'},403);
    const body=await request.json();
    const flight=await env.DB.prepare('SELECT * FROM flights WHERE id=?').bind(Number(body.flight_id)).first();
    if(!flight)return reply({error:'展品不存在'},404);
    // Withdrawn/hidden exhibits are editable by the site owner only. Ordinary
    // reviewers may still correct an exhibit assigned to them while screening.
    if(flight.status==='hidden'&&!isSA(user))return reply({error:'只有 SA 可以修改已下架展品'},403);
    if(!isSA(user)&&(flight.status!=='screening'||Number(flight.reviewer_id)!==Number(user.id)))return reply({error:'只能修改分配给自己的待审展品'},403);
    const fields=['submission_type','ticket_format','ticket_category','cabin_class','special_tags','airline','airline_iata','airline_icao','flight','airport','airport_iata','airport_icao','date','route','route_scope','departure_country','arrival_country','story','image'];
    for(const field of fields) if(body[field]!==undefined&&typeof body[field]!=='string')return reply({error:'字段格式错误'},400);
    for(const field of ['airline_iata','airline_icao','airport_iata','airport_icao'])if(body[field]!==undefined&&!validCatalogCode(body[field]))return reply({error:'航司或机场代码格式错误'},400);
    for(const field of ['departure_country','arrival_country'])if(body[field]!==undefined&&body[field]!==''&&!validCountry(body[field]))return reply({error:'国家或地区必须使用 ISO 3166-1 两位代码'},400);
    if(body.submission_type!==undefined&&!['boarding_pass','rail_ticket','metro_ticket'].includes(body.submission_type))return reply({error:'投稿类型无效'},400);
    if(body.ticket_format!==undefined&&!['paper','digital'].includes(body.ticket_format))return reply({error:'票据形式无效'},400);
    if(body.cabin_class!==undefined&&!['','economy','premium_economy','business','first_class','other'].includes(body.cabin_class))return reply({error:'舱等无效'},400);
    const allowedTags=['business','premium_economy','first_class','silver','gold','platinum','special_assistance','transfer','other','two_cabin'];
    if(body.special_tags!==undefined){let tags;try{tags=JSON.parse(body.special_tags);}catch{return reply({error:'行李标记格式无效'},400);}if(!Array.isArray(tags)||!tags.every(tag=>allowedTags.includes(tag)))return reply({error:'行李标记无效'},400);}
    if(body.route_scope!==undefined&&!['','domestic','international','regional'].includes(body.route_scope))return reply({error:'航线范围无效'},400);
    if((body.airline||'').length>200||(body.flight||'').length>30||(body.airport||'').length>200||(body.route||'').length>200||(body.departure_country||'').length>100||(body.arrival_country||'').length>100||(body.story||'').length>5000)return reply({error:'字段超出长度限制'},400);
    const value=field=>body[field]===undefined?(flight[field]??''):body[field];
    if(value('submission_type')==='rail_ticket'&&!['train_ticket','reimbursement_voucher','other'].includes(value('ticket_category')))return reply({error:'火车票票种无效'},400);
    if(value('submission_type')==='metro_ticket'&&!['single_trip','day_1','day_2','day_3','monthly','other'].includes(value('ticket_category')))return reply({error:'地铁票票种无效'},400);
    if(value('submission_type')==='boarding_pass'&&value('ticket_category'))return reply({error:'登机牌不能设置车票类别'},400);
    if(!['rail_ticket','metro_ticket'].includes(value('submission_type'))&&!['economy','premium_economy','business','first_class','other'].includes(value('cabin_class')))return reply({error:'请核对并选择舱等'},400);
    if(!['rail_ticket','metro_ticket'].includes(value('submission_type'))&&!['economy','premium_economy','business','first_class','other'].includes(value('cabin_class')))return reply({error:'请核对并选择舱等'},400);
    {
      const checked=await checkTicketImage(env,value('image'));
      if(checked.unavailable)return reply({error:'图片服务暂不可用，请稍后重试'},503);
      if(!checked.ok)return reply({error:'请先上传有效的 1280px、1 MB 以内 WebP 或 JPEG 图片'},413);
    }
    const result=await env.DB.prepare(`UPDATE flights SET submission_type=?,ticket_format=?,ticket_category=?,cabin_class=?,cabin_class_verified=CASE WHEN ?=1 THEN 1 ELSE cabin_class_verified END,special_tags=?,airline=?,airline_iata=?,airline_icao=?,flight=?,airport=?,airport_iata=?,airport_icao=?,date=?,route=?,route_scope=?,departure_country=?,arrival_country=?,story=?,image=? WHERE id=? AND status=? AND (?=1 OR reviewer_id=?)`)
      .bind(value('submission_type'),value('ticket_format'),value('ticket_category'),value('cabin_class'),body.cabin_class!==undefined&&!['rail_ticket','metro_ticket'].includes(value('submission_type'))?1:0,value('special_tags'),value('airline'),normalizedCode(value('airline_iata')),normalizedCode(value('airline_icao')),value('flight'),value('airport'),normalizedCode(value('airport_iata')),normalizedCode(value('airport_icao')),value('date'),value('route'),value('route_scope'),value('departure_country'),value('arrival_country'),value('story'),value('image'),Number(body.flight_id),flight.status,Number(isSA(user)),user.id).run();
    return result.meta.changes?reply({success:true}):reply({error:'展品状态已变化，请刷新后重试'},409);
  }
  if(path==='/api/appeal') {
    const body=await request.json(); const reason=String(body.reason||'').trim();
    if(!reason||reason.length>2000) return reply({error:'请填写不超过2000字的申诉理由'},400);
    const flight=await env.DB.prepare("SELECT id FROM flights WHERE id=? AND user_id=? AND status='rejected'").bind(Number(body.flight_id),user.id).first();
    if(!flight) return reply({error:'只能申诉自己被拒绝的展品'},403);
    const prior=await env.DB.prepare('SELECT id FROM appeals WHERE flight_id=?').bind(flight.id).first();
    if(prior) return reply({error:'该展品已提交过申诉'},409);
    await env.DB.prepare('INSERT INTO appeals(user_id,flight_id,reason) VALUES(?,?,?)').bind(user.id,flight.id,reason).run();return reply({success:true});
  }
  if(path==='/api/sa/appeal/approve'||path==='/api/sa/appeal/reject') {
    const body=await request.json(); const appeal=await env.DB.prepare("SELECT * FROM appeals WHERE id=? AND status='pending'").bind(Number(body.appeal_id)).first();
    if(!appeal) return reply({error:'申诉不存在或已处理'},409);
    if(body.flight_id!==undefined&&Number(body.flight_id)!==Number(appeal.flight_id)) return reply({error:'展品不匹配'},400);
    const approve=path.endsWith('/approve');
    const statements=[env.DB.prepare("UPDATE appeals SET status=?,resolved_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending'").bind(approve?'approved':'rejected',appeal.id)];
    if(approve) statements.push(env.DB.prepare("UPDATE flights SET status='screening',reject_reason=NULL,reviewer_id=NULL,rejected_at=NULL WHERE id=? AND status='rejected'").bind(appeal.flight_id));
    else statements.push(env.DB.prepare("UPDATE flights SET rejected_at=CURRENT_TIMESTAMP WHERE id=? AND status='rejected' AND reviewer_id=1").bind(appeal.flight_id));
    await env.DB.batch(statements);return reply({success:true});
  }
  return null;
}
