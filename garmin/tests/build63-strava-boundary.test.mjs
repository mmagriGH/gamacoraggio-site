import test from "node:test";
import assert from "node:assert/strict";
import strava,{hash} from "../worker/strava41.mjs";
test("Strava rejects private exercise payload and nested fields before storage or network",async()=>{
  const invite="a".repeat(64);
  const env={STRAVA_INVITES:JSON.stringify([await hash(invite)]),STRAVA_SECRET:"fixture",STRAVA_PEPPER:"fixture"};
  const base={operation:"upload",grant:"fixture",workoutID:"11111111-1111-1111-1111-111111111111",
    name:"EnduroStrength · Strength",sport:"WeightTraining",start:"2026-01-01T10:00:00Z",elapsed:"1200",visibility:"only_me"};
  for(const extra of [{reps:"10"},{weight:"40"},{exerciseID:"private"},{sets:[1]}, {description:"private"}, {payload:"encoded"}]){
    const req=new Request("https://gamacoraggio.com/endurostrength/api/strava/auto",{method:"POST",
      headers:{Authorization:"Bearer "+invite},body:JSON.stringify({...base,...extra})});
    assert.equal((await strava.fetch(req,env)).status,400);
  }
});
