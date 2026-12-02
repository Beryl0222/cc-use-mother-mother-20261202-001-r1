import { exercise } from "./http-flow.js";

const result = await exercise();
console.log(JSON.stringify(result, null, 2));
