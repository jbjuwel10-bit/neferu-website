"use strict";
const express=require("express");
const crypto=require("crypto");
const {Pool}=require("pg");
const app=express();
app.disable("x-powered-by");
app.set("trust proxy",1);
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.DATABASE_URL&&process.env.DATABASE_URL.includes("render.com")?{rejectUnauthorized:false}:undefined});
const ORIGIN="https://neferu.onrender.com";
app.use((req,res,next)=>{
 res.set({"X-Content-Type-Options":"nosniff","X-Frame-Options":"DENY","Referrer-Policy":"no-referrer","Cache-Control":"no-store"});
 if(req.headers.origin===ORIGIN){res.set({"Access-Control-Allow-Origin":ORIGIN,"Access-Control-Allow-Methods":"GET,POST,OPTIONS","Access-Control-Allow-Headers":"Content-Type,Authorization","Vary":"Origin"});}
 if(req.method==="OPTIONS")return res.sendStatus(204);
 next();
});
app.use(express.json({limit:"10kb"}));
const hits=new Map();
function rate(limit,windowMs){return(req,res,next)=>{const now=Date.now(),key=req.ip+req.path;const arr=(hits.get(key)||[]).filter(t=>now-t<windowMs);if(arr.length>=limit)return res.status(429).json({error:"Too many requests"});arr.push(now);hits.set(key,arr);next();};}
const clean=(v,max)=>String(v||"").trim().slice(0,max);
const PROJECTS=new Set(["jneferu","hotspot","writing"]);
async function init(){
 await pool.query(`CREATE TABLE IF NOT EXISTS downloads(project TEXT PRIMARY KEY,count BIGINT NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS visitors(id BIGSERIAL PRIMARY KEY,created_at TIMESTAMPTZ NOT NULL DEFAULT now());
 CREATE TABLE IF NOT EXISTS reviews(id BIGSERIAL PRIMARY KEY,name TEXT NOT NULL,stars INT NOT NULL CHECK(stars BETWEEN 1 AND 5),text TEXT NOT NULL,approved BOOLEAN NOT NULL DEFAULT false,created_at TIMESTAMPTZ NOT NULL DEFAULT now());
 CREATE TABLE IF NOT EXISTS reports(id BIGSERIAL PRIMARY KEY,text TEXT NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now());
 CREATE TABLE IF NOT EXISTS subscribers(id BIGSERIAL PRIMARY KEY,email TEXT UNIQUE NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT now());`);
}
app.get("/health",(req,res)=>res.json({ok:true}));
app.get("/api/stats",async(req,res,next)=>{try{
 const d=await pool.query("SELECT project,count FROM downloads");
 const v=await pool.query("SELECT COUNT(*)::int AS c FROM visitors");
 const counts={};d.rows.forEach(r=>counts[r.project]=Number(r.count));
 res.json({downloads:counts,visitors:v.rows[0].c});
}catch(e){next(e);}});
app.post("/api/visit",rate(30,60000),async(req,res,next)=>{try{await pool.query("INSERT INTO visitors DEFAULT VALUES");res.json({ok:true});}catch(e){next(e);}});
app.post("/api/download",rate(60,60000),async(req,res,next)=>{try{
 const project=clean(req.body&&req.body.project,30);
 if(!PROJECTS.has(project))return res.status(400).json({error:"Unknown project"});
 const r=await pool.query("INSERT INTO downloads(project,count) VALUES($1,1) ON CONFLICT(project) DO UPDATE SET count=downloads.count+1 RETURNING count",[project]);
 res.json({project,count:Number(r.rows[0].count)});
}catch(e){next(e);}});
app.get("/api/reviews",async(req,res,next)=>{try{
 const r=await pool.query("SELECT name,stars,text,created_at FROM reviews WHERE approved=true ORDER BY created_at DESC LIMIT 50");
 res.json({reviews:r.rows});
}catch(e){next(e);}});
app.post("/api/reviews",rate(5,3600000),async(req,res,next)=>{try{
 const name=clean(req.body&&req.body.name,40),text=clean(req.body&&req.body.text,500);
 const stars=Math.min(5,Math.max(1,parseInt(req.body&&req.body.stars,10)||0));
 if(!name||!text||!stars)return res.status(400).json({error:"Name, stars and review are required"});
 await pool.query("INSERT INTO reviews(name,stars,text) VALUES($1,$2,$3)",[name,stars,text]);
 res.status(201).json({ok:true,pending:true});
}catch(e){next(e);}});
app.post("/api/reports",rate(5,3600000),async(req,res,next)=>{try{
 const text=clean(req.body&&req.body.text,500);
 if(!text)return res.status(400).json({error:"Report text is required"});
 await pool.query("INSERT INTO reports(text) VALUES($1)",[text]);
 res.status(201).json({ok:true});
}catch(e){next(e);}});
app.post("/api/subscribe",rate(5,3600000),async(req,res,next)=>{try{
 const email=clean(req.body&&req.body.email,120).toLowerCase();
 if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return res.status(400).json({error:"Valid email required"});
 await pool.query("INSERT INTO subscribers(email) VALUES($1) ON CONFLICT(email) DO NOTHING",[email]);
 res.status(201).json({ok:true});
}catch(e){next(e);}});
function admin(req,res,next){
 const expected=process.env.ADMIN_PASSWORD||"";
 const given=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");
 if(!expected||given.length!==expected.length||!crypto.timingSafeEqual(Buffer.from(given),Buffer.from(expected)))
  return res.status(401).json({error:"Unauthorized"});
 next();
}
app.get("/api/admin",admin,async(req,res,next)=>{try{
 const [d,v,pending,reports,subs]=await Promise.all([
  pool.query("SELECT project,count FROM downloads"),
  pool.query("SELECT COUNT(*)::int AS c FROM visitors"),
  pool.query("SELECT id,name,stars,text,created_at FROM reviews WHERE approved=false ORDER BY created_at DESC LIMIT 100"),
  pool.query("SELECT id,text,created_at FROM reports ORDER BY created_at DESC LIMIT 100"),
  pool.query("SELECT COUNT(*)::int AS c FROM subscribers")]);
 res.json({downloads:d.rows,visitors:v.rows[0].c,pendingReviews:pending.rows,reports:reports.rows,subscribers:subs.rows[0].c});
}catch(e){next(e);}});
app.post("/api/admin/reviews/:id/approve",admin,async(req,res,next)=>{try{
 const id=parseInt(req.params.id,10);if(!id)return res.status(400).json({error:"Bad id"});
 await pool.query("UPDATE reviews SET approved=true WHERE id=$1",[id]);res.json({ok:true});
}catch(e){next(e);}});
app.post("/api/admin/reviews/:id/delete",admin,async(req,res,next)=>{try{
 const id=parseInt(req.params.id,10);if(!id)return res.status(400).json({error:"Bad id"});
 await pool.query("DELETE FROM reviews WHERE id=$1",[id]);res.json({ok:true});
}catch(e){next(e);}});
app.use((err,req,res,next)=>{console.error(err.message);res.status(500).json({error:"Server error"});});
const port=process.env.PORT||3000;
init().then(()=>app.listen(port,()=>console.log("Neferu API listening"))).catch(e=>{console.error("Database init failed",e.message);process.exit(1);});
