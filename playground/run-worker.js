import { runProgram } from "./run.js";

self.onmessage = ({ data }) => runProgram(data, (message) => self.postMessage(message));
