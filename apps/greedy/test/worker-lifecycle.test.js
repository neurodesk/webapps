import { testRegistrationRunner } from "../../../test-utils/registration-runner.mjs";
import { createRegistrationRunner } from "../src/registration-runner.js";

testRegistrationRunner(createRegistrationRunner, "affine");
