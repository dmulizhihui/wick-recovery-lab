#!/usr/bin/env python3
"""Collect time-bounded, private QA input for Wick Recovery Lab. Stdlib Python 3.10+.

No authentication is needed in the default mode. Selecting pro/demo uses a
local environment variable and never publishes the credential or raw provider
responses. Keep the normalized bundle out of a public repo; publish analyses.
"""
import argparse
from bisect import bisect_right
from datetime import datetime, timezone
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import Request, urlopen

QUOTE = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
POOLS = [
    ("JUP", "HfgjZDmexhFVD28Vkb1NbQwWeXP3uDcVTLPjSGHmRHhL", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", "jupiter-exchange-solana"),
    ("BONK", "8QaXeHBrShJTdtN1rWCccBxpSVvKksQ2PCu5nufb2zbk", "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", "bonk"),
    ("PYTH", "6UJJapjaWALGfDckjxPk6SgMtv4fuvPsmx3WPxc9VTEx", "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", "pyth-network"),
    ("SOL", "BVRbyLjjfSBcoyiYFuxbgKYnWuiFaF9CSXEa5vdSZ9Hh", "So11111111111111111111111111111111111111112", "solana"),
]
GECKO = "https://api.geckoterminal.com/api/v2"
CG = "https://api.coingecko.com/api/v3"
PRO = "https://pro-api.coingecko.com/api/v3"
B58 = re.compile(r"[1-9A-HJ-NP-Za-km-z]{80,90}")
UTC = timezone.utc

def utc(t):
    return datetime.fromtimestamp(t,UTC).isoformat().replace("+00:00","Z")

def amount(v):
    n=float(v)
    if not math.isfinite(n) or n<=0: raise ValueError("invalid positive quantity")
    return n

def binary_id(pool,swap):
    return hashlib.sha256((pool+":"+swap).encode()).hexdigest()[:22]

def tape_bounds(start, stop, fetched_at, first, last, saturated):
    if first is None or last is None:
        return None, None
    # Public trades exposes a rolling 24h window and caps the most recent rows.
    beginning = max(start, fetched_at - 86400)
    if saturated:
        beginning = max(beginning, first + 1)
    # A sample older than the cap's earliest trade may have other swaps in its minute.
    beginning = (beginning + 59) // 60 * 60
    # Conservative endpoint: no inference about an inactive or cached tail.
    ending = min(stop, last + 1)
    return beginning, ending

def write(path,obj):
    path.parent.mkdir(parents=True,exist_ok=True)
    temp=path.with_name(path.name+".tmp")
    temp.write_text(json.dumps(obj,separators=(",",":"),allow_nan=False,ensure_ascii=False)+"\n",encoding="utf-8")
    temp.replace(path)

class Client:
    def __init__(self,mode,raw_dir):
        self.raw_dir=raw_dir
        self.last={}
        self.manifest=[]
        self.market=PRO if mode=="pro" else CG
        self.onchain=GECKO if mode=="keyless" else self.market+"/onchain"
        self.keys={}
        if mode in {"pro","demo"}:
            kind=mode.upper()
            key=os.environ.get("COINGECKO_"+kind+"_API_KEY")
            if not key: raise ValueError("selected API mode needs COINGECKO_"+kind+"_API_KEY")
            self.keys[urlsplit(self.market).hostname]={"x-cg-"+mode+"-api-key":key}
        self.interval=6.2 if mode=="keyless" else 2.1
    def get(self,label,base,path,params=None):
        url=base+path + (("?"+urlencode(params)) if params else "")
        host=urlsplit(url).hostname
        for i in range(3):
            dt=time.monotonic()-self.last.get(host,0)
            if dt<self.interval: time.sleep(self.interval-dt)
            self.last[host]=time.monotonic()
            headers={"User-Agent":"Wick-Recovery-Lab/1.0","Accept":"application/json"}
            request=Request(url,headers=headers)
            for key,value in self.keys.get(host,{}).items():
                request.add_unredirected_header(key,value)
            try:
                with urlopen(request,timeout=20) as response:
                    raw=response.read()
                break
            except HTTPError as e:
                if i==2 or e.code not in {429,500,502,503,504}: raise
                wait=e.headers.get("Retry-After","")
                time.sleep(min(60,max(7*2**i,int(wait) if wait.isdigit() else 0)))
            except (TimeoutError,URLError):
                if i==2: raise
                time.sleep(3*2**i)
        digest=hashlib.sha256(raw).hexdigest()
        observed=int(time.time())
        self.manifest.append({"name":label,"url":url,"fetchedAt":utc(observed),"sha256":digest})
        if self.raw_dir:
            self.raw_dir.mkdir(parents=True,exist_ok=True)
            (self.raw_dir/(label+".json")).write_bytes(raw)
        return json.loads(raw),url

class CapturedClient:
    """Rebuild from locally retained receipts, checking every URL and digest."""
    def __init__(self, snapshot, raw_dir):
        if raw_dir is None:
            raise ValueError("--replay-from requires --raw pointing to saved receipts")
        self.raw_dir = raw_dir
        self.onchain = snapshot["onchainProvider"]
        self.market = PRO if self.onchain.startswith(PRO + "/") else CG
        self.manifest = []
        self.receipts = {item["name"]: item for item in snapshot["provenance"]}
        if len(self.receipts) != len(snapshot["provenance"]):
            raise ValueError("duplicate names in receipt manifest")

    def get(self, label, base, path, params=None):
        url = base + path + (("?" + urlencode(params)) if params else "")
        receipt = self.receipts[label]
        if receipt["url"] != url:
            raise ValueError("receipt URL mismatch for " + label)
        data = (self.raw_dir / (label + ".json")).read_bytes()
        if hashlib.sha256(data).hexdigest() != receipt["sha256"]:
            raise ValueError("receipt digest mismatch for " + label)
        self.manifest.append(receipt)
        return json.loads(data), url

def collect(args):
    # Track a common *closed* candle cutoff, across all API calls in the run.
    symbols = args.symbols
    if args.replay_from:
        snapshot = json.loads(args.replay_from.read_bytes())
        if snapshot["schemaVersion"] != 1:
            raise ValueError("unsupported capture version")
        if not symbols:
            symbols = {pool["symbol"] for pool in snapshot["pools"]}
        stop = int(snapshot["asOf"])
        feed = CapturedClient(snapshot, args.raw)
    else:
        stop = int(time.time()) // 60 * 60
        feed = Client(args.mode,args.raw)
    start=stop-86400
    def market(coin):
        raw,url=feed.get("cg-"+coin,feed.market,"/coins/"+coin+"/market_chart",{"vs_currency":"usd","days":1})
        return sorted((int(ms)//1000,amount(val)) for ms,val in raw["prices"] if start-600<=int(ms)//1000<stop),url

    quote_ref,quote_url=market("usd-coin")
    quote_ts=[t for t,_ in quote_ref]
    out={"schemaVersion":1,"asOf":stop,"asOfISO":utc(stop),"network":"solana","unit":"USDC","onchainProvider":feed.onchain,"pools":[]}
    for sym,pool,base_mint,cg_id in POOLS:
        if symbols and sym not in symbols: continue
        path="/networks/solana/pools/"+pool
        meta,meta_url=feed.get(sym+"-pool",feed.onchain,path,{"include":"base_token,quote_token,dex"})
        pooldata=meta["data"]; rel=pooldata["relationships"]; att=pooldata["attributes"]
        expected = (pool, "solana_" + base_mint, "solana_" + QUOTE)
        actual = (att["address"], rel["base_token"]["data"]["id"], rel["quote_token"]["data"]["id"])
        if actual != expected:
            raise ValueError("pool mint mismatch for " + sym)
        raw,candle_url=feed.get(sym+"-ohlcv",feed.onchain,path+"/ohlcv/minute",
                                {"aggregate":1,"currency":"token","token":"base","limit":1000,
                                 "include_empty_intervals":"false","before_timestamp":stop})
        if (raw["meta"]["base"]["address"], raw["meta"]["quote"]["address"]) != (base_mint, QUOTE):
            raise ValueError("candle mint mismatch for " + sym)
        candles={}
        for entry in raw["data"]["attributes"]["ohlcv_list"]:
            t=int(entry[0]); o,h,l,c=map(amount,entry[1:5]); v=float(entry[5])
            if not math.isfinite(v) or not l<=min(o,c)<=max(o,c)<=h or t%60: raise ValueError("inconsistent candle "+sym)
            if t<start or t+60>stop or v<=0: continue
            if t in candles and candles[t]!=[t,o,h,l,c,v]: raise ValueError("conflicting candle")
            candles[t]=[t,o,h,l,c,v]

        raw,tape_url=feed.get(sym+"-trades",feed.onchain,path+"/trades")
        tape_fetched=int(datetime.fromisoformat(feed.manifest[-1]["fetchedAt"].replace("Z","+00:00")).timestamp())
        tape={}; first=None; last=None; counter={"anomalous":0,"otherPair":0,"outside":0,"duplicates":0}
        for swap in raw["data"]:
            a=swap["attributes"]; t=int(datetime.fromisoformat(a["block_timestamp"].replace("Z","+00:00")).timestamp())
            first=t if first is None else min(first,t);last=t if last is None else max(last,t)
            if t<start or t>=stop:
                counter["outside"]+=1;continue
            if a.get("is_anomalous"):
                counter["anomalous"]+=1;continue
            fr,to=a["from_token_address"],a["to_token_address"]
            if (fr,to)==(QUOTE,base_mint):
                side="buy"; q=amount(a["from_token_amount"]); b=amount(a["to_token_amount"])
            elif (fr,to)==(base_mint,QUOTE):
                side="sell"; b=amount(a["from_token_amount"]); q=amount(a["to_token_amount"])
            else:
                counter["otherPair"]+=1;continue
            if a.get("kind")!=side: raise ValueError("trade direction disagrees with token flow")
            sig=a["tx_hash"]
            if not B58.fullmatch(sig): raise ValueError("Unexpected Solana signature")
            identity=swap["id"]
            row={"t":t,"side":side,"price":q/b,"quoteAmount":q,"baseAmount":b,
                 "signature":sig,"block":int(a["block_number"]),"id":binary_id(pool,identity)}
            if identity in tape:
                if row!=tape[identity]: raise ValueError("conflicting swap ID")
                counter["duplicates"]+=1
            tape[identity]=row
        count=len(raw["data"])
        benchmark_data,base_url=market(cg_id);benchmark=[]
        for t,dollars in benchmark_data:
            i=bisect_right(quote_ts,t)-1
            if i>=0 and t-quote_ref[i][0]<=600:
                benchmark.append([t,dollars/quote_ref[i][1]])
        txs=att["transactions"]["h24"]
        crows=sorted(candles.values()); trows=sorted(tape.values(),key=lambda x:(x["t"],x["block"],x["id"]))
        tape_from,tape_until=tape_bounds(start,stop,tape_fetched,first,last,count>=300)
        coverage={"startRequested":start,"endExclusive":stop,"firstCandle":crows[0][0] if crows else None,
                  "lastCandle":crows[-1][0] if crows else None,"firstReturnedSwap":first,"lastReturnedSwap":last,
                  "swapRowsReturned":count,"tradeEndpointSaturated":count>=300,"swapExcluded":counter,
                  "fullyObservedFrom":tape_from,"fullyObservedUntilExclusive":tape_until,
                  "providerReturnedTradesAreNotProofOfCompleteChainHistory":True}
        out["pools"].append({"id":pool,"name":sym+"/USDC","symbol":sym,"dex":rel["dex"]["data"]["id"],"baseMint":base_mint,
                             "quoteMint":QUOTE,"reserveUsd":float(att["reserve_in_usd"]) if att.get("reserve_in_usd") else None,
                             "swaps24hAtFetch":int(txs["buys"])+int(txs["sells"]),"candles":crows,"trades":trows,
                             "benchmark":benchmark,"benchmarkCoinId":cg_id,"coverage":coverage,
                             "source":{"meta":meta_url,"candles":candle_url,"trades":tape_url,"benchmark":base_url,
                                       "benchmarkQuote":quote_url,"poolExplorer":"https://www.geckoterminal.com/solana/pools/"+pool}})
        print(f"{sym}: {len(crows)} candles, {len(trows)} trades, {len(benchmark)} market benchmark rows; partial tape cap={count>=300}",flush=True)
    if not out["pools"]: raise ValueError("No requested pools")
    out["provenance"]=feed.manifest
    write(args.output,out)

if __name__=="__main__":
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--mode",choices=["keyless","demo","pro"],default="keyless")
    p.add_argument("--symbols",nargs="+",choices=[r[0] for r in POOLS])
    p.add_argument("--raw",type=Path,help="Optional private directory for exact responses, never public source.")
    p.add_argument("--replay-from", type=Path, help="Rebuild without a network call from a previous local bundle and its --raw receipts.")
    p.add_argument("--output",type=Path,default=Path.home()/".wick-recovery-lab"/"private"/"observations.json",
                   help="Private normalized input; defaults to ~/.wick-recovery-lab/private/observations.json.")
    try:
        args=p.parse_args()
        repo=Path(__file__).resolve().parents[1]
        for name in ("output","raw","replay_from"):
            value=getattr(args,name)
            if value is None: continue
            path=value.expanduser().resolve()
            if path.is_relative_to(repo):
                p.error("Keep --"+name.replace("_","-")+" outside the public project and its web root.")
            setattr(args,name,path)
        if args.replay_from and args.replay_from==args.output:
            p.error("Use a distinct private --output to preserve the original capture.")
        collect(args)
    except (OSError,URLError,ValueError,KeyError) as exc:
        sys.exit("Collection failed: "+str(exc))

