use super::{State, bots, schedule};
use crate::{db::Db, secrets, shared_bots};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

pub(super) fn all(db: &mut Db) -> Result<Vec<State>> {
    db.query("select bot_id as id, binding, device, source_device, revision, definition, routing, enabled from agent_shared_bots",&[])?
        .into_iter().map(|row| Ok(State{
            id:row["id"].as_str().context("missing bot ID")?.into(),
            binding:row["binding"].as_str().context("missing hub binding")?.into(),
            device:row["device"].as_str().context("missing device")?.into(),
            source:row["source_device"].as_str().context("missing source")?.into(),
            revision:row["revision"].as_i64().context("missing revision")?,
            definition:row["definition"].clone(), routing:row["routing"].clone(),
            enabled:row["enabled"]==true,..State::default()
        })).collect()
}

fn routes(def: &Value) -> Value {
    let mut result = json!({"listener":def["listener"],"tools":def["tools"],"rules":{}});
    for rule in def["schedules"].as_array().into_iter().flatten() {
        if let Some(id) = rule["id"].as_str() {
            result["rules"][id] = json!({"preferred":rule["preferred"],"alternate":rule["alternate"],"zone":rule["zone"]});
        }
    }
    result
}

pub(super) fn draft(db: &mut Db, state: &State) -> Result<Value> {
    let b = bots::get(db, &state.id)?.context("no such bot")?;
    let mut schedules = Vec::new();
    for s in schedule::list(db, &b.id)? {
        let r = &state.routing["rules"][&s.id];
        let zone = r["zone"]
            .as_str()
            .or(state.routing["zone"].as_str())
            .unwrap_or("UTC");
        schedules.push(json!({"id":s.id,"name":s.name,"cron":s.cron,"prompt":s.prompt,"enabled":s.enabled,
            "preferred":r["preferred"].as_str().unwrap_or(&state.device),"alternate":r["alternate"],"zone":zone}));
    }
    schedules.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    Ok(
        json!({"name":b.name,"provider":b.provider.name(),"mode":b.mode,"model":b.model,"effort":b.effort,
        "role":b.role,"instructions":b.instructions,"agentDefaults":b.others_json(),"face":b.face,"hue":b.hue,
        "slack":b.slack,"sandbox":b.sandbox,"listener":state.routing["listener"],"tools":state.routing["tools"],
        "schedules":schedules}),
    )
}

pub(super) fn save_binding(db: &mut Db, s: &State) -> Result<()> {
    db.query("insert into agent_shared_bots (bot_id,binding,device,source_device,revision,definition,routing,enabled)
        values ($1::uuid,$2,$3,$4,$5::bigint,$6::jsonb,$7::jsonb,$8)
        on conflict (bot_id) do update set revision=excluded.revision,definition=excluded.definition,
        routing=excluded.routing,enabled=excluded.enabled",
        &[json!(s.id),json!(s.binding),json!(s.device),json!(s.source),json!(s.revision),
          json!(s.definition.to_string()),json!(s.routing.to_string()),json!(s.enabled)])?;
    Ok(())
}

/// Disable the old timer before another machine can learn about it.
pub(super) fn stage(
    db: &mut Db,
    id: &str,
    device: &str,
    binding: &str,
    zone: &str,
) -> Result<State> {
    db.transaction(|db|{
        let bot=bots::get(db,id)?.context("no such bot")?;
        ensure!(db.query("select 1 from agent_shared_bots where bot_id=$1::uuid",&[json!(id)])?.is_empty(),"bot already shared");
        let tools=db.query("select name from agent_bot_tools where bot_id=$1::uuid order by name",&[json!(id)])?
          .into_iter().map(|mut row|row["name"].take()).collect::<Vec<_>>();
        let mut s=State{id:id.to_owned(),device:device.into(),source:device.into(),binding:binding.into(),enabled:true,
            routing:json!({"zone":zone,"listener":device,"tools":tools}),..State::default()};
        s.definition=draft(db,&s)?;
        shared_bots::validate(&s.definition).map_err(anyhow::Error::msg)?;
        s.routing=routes(&s.definition);
        s.routing["zone"]=json!(zone);
        db.query("update agent_bot_schedules set shared_enabled=enabled,enabled=false where bot_id=$1::uuid",&[json!(id)])?;
        save_binding(db,&s)?;
        secrets::bind_bot(db.root_path()?,&bot.name,id,true)?;
        Ok(s)
    })
}

pub(super) fn unshare(db: &mut Db, id: &str, now: i64, events: &Value) -> Result<()> {
    db.transaction(|db|{
        super::super::shared_slack::restore_ledger(db,events)?;
        db.query("update agent_bot_schedules set enabled=coalesce(shared_enabled,false),shared_enabled=null,
                resume_at=date_trunc('minute',greatest(now(),to_timestamp($2::bigint)))+interval '1 minute'
                where bot_id=$1::uuid",&[json!(id),json!(now)])?;
        db.query("delete from agent_shared_bots where bot_id=$1::uuid",&[json!(id)])?;
        Ok(())
    })
}

pub(super) fn install(
    db: &mut Db,
    s: &mut State,
    remote: &Value,
    expected: Option<&Value>,
) -> Result<()> {
    let d = &remote["definition"];
    shared_bots::validate(d).map_err(anyhow::Error::msg)?;
    let revision = remote["revision"]
        .as_i64()
        .context("invalid bot revision")?;
    let name = d["name"].as_str().context("missing bot name")?;
    let mut next = s.clone();
    next.revision = revision;
    next.definition = d.clone();
    next.routing = routes(d);
    next.routing["zone"] = s.routing["zone"].clone();
    db.transaction(|db|{
        let root=db.root_path()?.to_owned();
        if let Some(old)=expected{
            db.query("select id from agent_bots where id=$1::uuid for update",&[json!(s.id)])?;
            ensure!(draft(db,s)?==*old,"bot changed during sync");
            // A changed permission policy must be approved again on this device.
            if old["sandbox"]!=d["sandbox"] || old["mode"]!=d["mode"] || old["provider"]!=d["provider"] {
                next.enabled=false;
            }
        }else{
            ensure!(db.query("select 1 from agent_bots where id=$1::uuid or name=$2",&[json!(s.id),json!(name)])?.is_empty(),
                "A local bot has the same name or ID. Rename it before importing the shared bot.");
            db.query("insert into agent_bots(id,name,cwd,hook) values($1::uuid,$2,'','')",&[json!(s.id),json!(name)])?;
            secrets::bind_bot(&root,name,&s.id,false)?;
            secrets::set_bot_hook(&root,name,&s.id,&bots::new_secret())?;
        }
        // Only the explicitly validated fields can be applied. Folder and secrets stay local.
        let current=bots::get(db,&s.id)?.context("missing local bot")?;
        if current.name!=name {
            ensure!(db.query("select 1 from agent_bots where name=$1",&[json!(name)])?.is_empty(),"A local bot already has the shared name");
        }
        db.query("update agent_bots set name=$2,provider=$3,mode=$4,model=$5,effort=$6,role=$7,
            instructions=$8,agent_defaults=$9::jsonb,face=$10,hue=$11::int,sandbox=$12,slack=$13 where id=$1::uuid",
            &[json!(s.id),json!(name),d["provider"].clone(),d["mode"].clone(),d["model"].clone(),d["effort"].clone(),d["role"].clone(),
              d["instructions"].clone(),json!(d["agentDefaults"].to_string()),d["face"].clone(),d["hue"].clone(),d["sandbox"].clone(),d["slack"].clone()])?;
        let rules=d["schedules"].as_array().context("missing rules")?;
        db.query("delete from agent_bot_schedules where bot_id=$1::uuid and id not in
            (select (x->>'id')::uuid from jsonb_array_elements($2::jsonb) as x)",&[json!(s.id),json!(d["schedules"].to_string())])?;
        db.query("update agent_bot_schedules set name=id::text where bot_id=$1::uuid",&[json!(s.id)])?;
        for rule in rules{
            let rows=db.query("insert into agent_bot_schedules (id,bot_id,name,cron,prompt,enabled,shared_enabled)
                values($1::uuid,$2::uuid,$3,$4,$5,false,$6)
                on conflict(id) do update set name=excluded.name,cron=excluded.cron,prompt=excluded.prompt,
                enabled=false,shared_enabled=excluded.shared_enabled where agent_bot_schedules.bot_id=excluded.bot_id returning id",
                &[rule["id"].clone(),json!(s.id),rule["name"].clone(),rule["cron"].clone(),rule["prompt"].clone(),rule["enabled"].clone()])?;
            ensure!(!rows.is_empty(),"schedule belongs to another bot");
        }
        save_binding(db,&next)?;
        if current.name!=name { secrets::rename_bot(&root,&current.name,name)?; }
        Ok(())
    })?;
    *s = next;
    Ok(())
}
